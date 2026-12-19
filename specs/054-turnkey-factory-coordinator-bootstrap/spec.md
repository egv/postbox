# Feature Specification: Turnkey Server Coordinator Bootstrap & Factory Web Portal Auth

**Feature Branch**: `[feat/054-turnkey-factory-coordinator-bootstrap]`

**Created**: 2026-12-15

**Status**: Draft

**Base**: `origin/main` (`578dd42`, building on `026`, `044`, `045`, `053`)

**Input**: Server-first multi-user Postbox Software Factory (Milestone M1) — eliminate manual `SHARED_CONFIG_FILE` / `scope_put` / `grant_put` ceremony with one-command `postbox coordinator init`, multi-repo management, and GitHub-authenticated Factory Web Portal sessions for contributors.

## Problem Context

The shared GitHub pipeline (`026`, `044`, `045`) already implements label-triggered admission (`postbox`), polling + optional webhooks (`SharedReconciler`), two-way `needs-author` Q&A (`SharedGitHubProjector`), and `PM -> Dev -> Review -> QA -> PR` (`shared-qa-pr.ts`). Standing up a real server today fails the "shortest path" bar because operators must manually:

1. Generate and `chmod 0600` three separate secret files (`replayKeyFile`, `automationCredentialFile`, `SHARED_CONFIG_FILE`), compute SHA-256 token hashes, and craft an exact JSON schema matching `src/config/shared-file.ts`.
2. Call `POST /v1/shared/scopes` (`scope_put`) and `grant_put` by hand with raw numeric GitHub `installationId` and `repositoryId` values before polling begins.
3. Manage contributor onboarding without a GitHub-authenticated browser session on the coordinator (needed by `055` for zero-install API key and subscription account contribution).

## Exclusive File Territory (Parallel Crew Boundary)

- **New files**:
  - `src/cli/coordinator-init.ts`
  - `src/services/portal-auth.ts`
  - `src/http/routes/factory-portal.ts`
  - `tests/integration/factory-bootstrap-054.test.ts`
- **Permitted existing files**:
  - `src/cli/pool-coordinator.ts` (dispatch `init`, `repo add`, `repo list`, `service install` subcommands + mount portal auth routes)
  - `src/config/shared-file.ts` (optional `portal` config block: GitHub OAuth client ID/secret file, session signing key file, allowed org/repo list)
  - `src/http/app.ts` (mount `/factory` portal shell & `/v1/portal/auth/*` routes under `listenerProfile === 'shared'`)

## User Scenarios & Testing *(mandatory)*

### User Story 1 - One-Command Coordinator Bootstrap (`postbox coordinator init`) (Priority: P1)

An operator provisions a fresh Linux server for the Postbox Software Factory by running one command with their GitHub App credentials and target repository (`owner/repo`). The CLI validates the GitHub App installation, resolves numeric `installationId` and `repositoryId`, generates all `0600` secret/config files, initializes SQLite, seeds the repository scope + default watcher/reconciler/operator grants, and prints the ready-to-run coordinator start command and first specialist invite command.

**Why this priority**: Unblocks standing up a real multi-user factory server in under 5 minutes without hand-editing private JSON or calling low-level `026` bootstrap endpoints.

**Independent Test**: Run `postbox coordinator init` against a loopback fake GitHub API and a temp state directory; assert all generated files have mode `0600` (non-symlink), `loadSharedFile()` accepts the generated `coordinator.json`, `runPoolCoordinator()` boots and immediately polls the fake repo, and a `postbox`-labeled open issue is admitted automatically without any manual `scope_put` call.

**Acceptance Scenarios**:

1. **Given** a GitHub App ID, App slug, RSA PEM path, public coordinator origin, and `--repo owner/repo`, **When** the operator runs `postbox coordinator init`, **Then** the CLI verifies the App installation has `issues: write`, `pull_requests: write`, `contents: read`, and `metadata: read`, writes `0600` `replay.key`, `automation.token`, `operator.token`, `vault.key` (32-byte master key for `055`), and `coordinator.json` (`pipelineExtensions: true`), seeds the `owner/repo` scope and automation watcher/reconciler grants in SQLite, and prints zero raw secrets to stdout/logs (only file paths).
2. **Given** an already-initialized coordinator directory, **When** `postbox coordinator init` is re-run without `--force`, **Then** it fails closed without overwriting existing keys or credentials.
3. **Given** a running coordinator directory, **When** the operator runs `postbox coordinator repo add --repo owner/repo2 [--label postbox]`, **Then** it validates App installation access for `owner/repo2`, registers the scope and automation permissions, and enables polling for the new repository without restarting or breaking existing scopes.

---

### User Story 2 - GitHub-Authenticated Factory Web Portal Session (Priority: P1)

Any teammate opens `https://<coordinator>/factory` in a browser, signs in with GitHub (OAuth Authorization Code + PKCE, or GitHub Device Flow fallback), and receives an `HttpOnly`, `Secure`, `SameSite=Lax` signed session cookie bound to their verified GitHub user ID, login, and repository collaborator standing across configured factory scopes.

**Why this priority**: Enables zero-laptop-install onboarding (`055`) where teammates contribute API keys and OAuth subscription profiles through a browser without ever installing `postbox` or `claudexor` locally.

**Independent Test**: Complete a simulated GitHub OAuth callback against the loopback server for (a) a repo collaborator and (b) an unaffiliated GitHub user; assert collaborator receives a valid signed session cookie and can access `GET /v1/portal/me` (listing their authorized scopes), while the unaffiliated user is rejected with `403 FORBIDDEN` and receives no session cookie.

**Acceptance Scenarios**:

1. **Given** a configured `portal` GitHub OAuth client, **When** a user with `pull` + collaborator/member standing on at least one enabled factory scope completes login, **Then** the coordinator creates a signed server-side session (`POST /v1/portal/auth/logout` revokes it) and returns `{ githubUserId, githubLogin, role: 'operator' | 'contributor', scopes[] }`.
2. **Given** a GitHub user with no standing on any configured factory scope, **When** they complete GitHub OAuth, **Then** login is denied (`403`) and no session is persisted.
3. **Given** a mutating `/v1/portal/*` request, **When** `Origin` / CSRF token validation fails, **Then** the request is rejected (`403`) before touching store or credential services.

---

### User Story 3 - Always-On Coordinator Service Installation (Priority: P2)

An operator installs the central coordinator as a `systemd` service (`postbox coordinator service install`) so the coordinator, GitHub poller, and Factory Web Portal survive server reboots with clean `SIGTERM` shutdown and `0600` environment file hygiene.

**Why this priority**: Ensures the central factory server is genuinely always-on and recovers cleanly across OS updates and reboots.

**Independent Test**: Run `postbox coordinator service install --dry-run` (or targeting a temp unit dir); assert valid `systemd` unit + `0600` env file with `UMask=0077`, `Restart=on-failure`, and no raw token literals inline in the unit file.

**Acceptance Scenarios**:

1. **Given** an initialized coordinator state directory, **When** the operator runs `postbox coordinator service install --unit-dir <dir>`, **Then** it writes a `postbox-coordinator.service` unit referencing `SHARED_CONFIG_FILE` and `POSTBOX_DB` without embedding secrets in `ExecStart`.

---

### Edge Cases

- **Missing GitHub App permissions**: If the App installation lacks `issues: write` or `pull_requests: write`, `coordinator init` fails with an explicit remediation message naming the missing permission rather than writing a broken config.
- **No public webhook URL**: `webhookSecretFile` remains optional; `SharedReconciler` polling runs automatically on boot so the factory works behind VPN/Tailscale or before webhooks are configured.
- **Symlink / loose-permission directories**: `coordinator init` refuses to write secrets into symlinked paths or world-readable directories, enforcing `0700` on the state directory and `0600` on all secret files (matching `src/config/shared-file.ts` `O_NOFOLLOW` invariants).
- **Revoked repo access**: Portal sessions re-verify GitHub collaborator standing on a bounded TTL (default 15 minutes) and immediately drop scopes when access is revoked.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: Implement `postbox coordinator init` in `src/cli/coordinator-init.ts` accepting `--state-dir`, `--coordinator-url`, `--repo <owner/repo>`, `--github-app-id`, `--github-app-slug`, `--github-private-key`, optional `--eligible-label` (default `postbox`), optional `--binary-base-url`, optional `--portal-github-client-id` / `--portal-github-client-secret-file`, and optional `--webhook-secret-file`.
- **FR-002**: `coordinator init` MUST generate cryptographically random 32-byte `replay.key` and `vault.key`, distinct `automation.token` (scoped strictly to `watch` + `reconcile`) and `operator.token` (scoped to `operator`), store only SHA-256 hashes in `coordinator.json`, enforce `0700`/`0600` permissions, and seed the initial SQLite scope and grants transactionally.
- **FR-003**: Implement `postbox coordinator repo add` and `postbox coordinator repo list` to add/inspect GitHub repository scopes against the coordinator's SQLite store without manual JSON edits.
- **FR-004**: Implement `PortalAuthService` (`src/services/portal-auth.ts`) and `/v1/portal/auth/{start,callback,device,logout}` + `GET /v1/portal/me` (`src/http/routes/factory-portal.ts`) with CSRF state/nonce verification, `HttpOnly`/`Secure`/`SameSite=Lax` cookies, collaborator verification against enabled scopes, and server-side session revocation.
- **FR-005**: Mount the `/factory` Web Portal HTML shell alongside `/mission-control` under `listenerProfile === 'shared'`, providing navigation between Mission Control, My Keys & Accounts (`055`), and Specialist Hosts (`056`).
- **FR-006**: Implement `postbox coordinator service install` supporting `--dry-run` and `--unit-dir` to emit a hardened `systemd` unit (`UMask=0077`, `NoNewPrivileges=true`).

### Key Entities

- **FactoryBootstrapLayout**: `{ stateDir, dbPath, configPath, replayKeyPath, vaultKeyPath, automationTokenPath, operatorTokenPath }` (all secret files `0600`, state dir `0700`).
- **PortalSession**: `{ sessionId, githubUserId, githubLogin, role: 'operator' | 'contributor', authorizedScopeIds[], createdAt, expiresAt, verifiedAt, revokedAt? }`.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: A clean server goes from zero config to a live polling coordinator admitting a `postbox`-labeled GitHub issue in 1 CLI command (`postbox coordinator init`) + 1 server start, with zero manual JSON editing or `curl` scope calls.
- **SC-002**: 100% of generated secret files pass `loadSharedFile()` strict `0600`/non-symlink validation and zero secret material appears in stdout, stderr, or structured logs.
- **SC-003**: Unaffiliated GitHub accounts are denied Portal access (`403`) in 100% of test cases; collaborator login/logout and CSRF checks pass integration tests.

## Assumptions

- Production multi-user GitHub attribution uses a GitHub App (no personal PAT pretending to be a bot).
- The same coordinator process serves `/mission-control`, `/factory`, `/v1/shared/*`, `/v1/pool/*`, and `/v1/portal/*`.
