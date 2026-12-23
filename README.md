# Postbox

<a href="https://mitncpulse.dev/#repo/egv/postbox" target="_blank" rel="noopener noreferrer">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://mitncpulse.dev/badges/1449786200.svg"/>
    <img src="https://mitncpulse.dev/badges/1449786200-light.svg" alt="egv/postbox | MITNC Pulse" width="138" height="24"/>
  </picture>
</a>

**Website & Docs:** [postbox.bezalel.tech](https://postbox.bezalel.tech/) · **Русский:** [postbox.bezalel.tech/ru/](https://postbox.bezalel.tech/ru/) · **License:** [MITNC-1.0](LICENSE)

Server-first, agent-agnostic **multi-user AI software factory, Mission Control, and crew orchestrator**. Postbox coordinates autonomous coding agents (`claude-code`, `codex`, `bb`, `claudexor`, plus pooled `glm` / `kimi` via a central gateway) across distributed hosts — turning GitHub Issues into planned task DAGs, executing work in isolated Git worktrees, enforcing independent code review and opt-in Verification Packs pinned to the unchanged candidate SHA, and delivering verified Pull Requests with full `## Decisions` audit trails.

The engine ships as a single TypeScript/SQLite WAL library with 1:1 HTTP/JSON and MCP transports, a browser **Mission Control** (`/mission-control`) and **`/factory`** onboarding portal, a 20-tool remote **Operator MCP** (`postbox factory-mcp`), a standalone compiled runner CLI (`postbox`), and an optional embedded BB sidebar plugin ([`bb-plugin-postbox/`](bb-plugin-postbox/)).

## Highlights

- **Turnkey Central Coordinator & `/factory` Portal**: One-command `pool-coordinator.ts init` bootstraps a `0700` state directory, verifies the GitHub App installation, generates `0600` secrets (`operator.token`, `webhook.secret`, `vault.key`), and renders a hardened `systemd` unit. Teammates sign in via GitHub OAuth or Device Flow at `/factory`.
- **Central Credential Plane (`Key Vault` + `LLM Gateway` + `claudexord`)**: Pooled `GLM` and `Kimi` API keys are encrypted at rest with `AES-256-GCM` + AAD owner binding (`src/services/key-vault.ts`), with immediate buffer zeroing (`secret.fill(0)`) and per-key RPM / daily USD caps. Managed `claudexord` pools team OAuth subscriptions (`claude`, `codex`, `agy`). Runner machines never receive raw upstream API keys — they call `/v1/llm/:provider/*` with scoped runner tokens.
- **Class A / B / C Decision Taxonomy & Quiet Supervision**: Project boundaries (`Class A`) are set up front; workers resolve tactical engineering choices autonomously (`Class B`, recorded append-only in `task_decision`, enforced by `CLASS_B_AUTONOMOUS_REQUIRED`); only out-of-scope or product escalations (`Class C`, 7 default categories in `src/domain/decisions.ts`) raise the owner attention signal in Mission Control (`Needs Author`, `Needs Triage`, `Active`, `Recently Finished`, `History`).
- **Writer ≠ Reviewer + Unchanged-SHA Verification Packs**: Workers never self-approve. A fresh read-only Reviewer evaluates calibrated `P1 / P2 / P3` verdicts (`ContradictoryVerdictError` guard + Architect Step-Back). Opt-in plugin Verification Packs (`ApprovedProfileManifest`, SHA-256 pinned scripts) support any stack (`pytest`, `go`, `browser`, `android`, `specguard`, or custom packs) — running on Linux verifier hosts (`mode: verifier_executor`) inside `systemd-run --user --scope` + `bubblewrap` (`--unshare-all`, read-only input, no `.git`, no host credentials) — with review, verification, and PR publication bound to the exact unchanged commit SHA.
- **Arbitrary `--capabilities` Placement & Always-On Daemons**: Pure, regex-free `.postbox/crew.yaml` `placement.rules` route tasks by GitHub labels, path globs, and role to any number of hosts (Linux servers, macOS Xcode hosts, GPU nodes, verifier hosts) with capability-starvation diagnostics. `postbox service install` sets up `systemd` (Linux) or `launchd` (macOS) daemons with 300s graceful `SIGTERM` drain and `RAM Guard` (`/proc/meminfo` / `vm_stat`).
- **Quota Auto-Failover & 3-Layer Secret Guard**: Deterministic `paused_limit` (429) failover chains switch models/providers with zero task retries burned (code or test failures never downgrade the model). Pre-spawn `env` scrubbing, live hook telemetry redaction, and pre-commit diff scanning (`SECRET_LEAK_DETECTED`) guard every run.
- **Zero-SSH Remote Operations (`postbox factory-mcp`)**: 20 `factory_*` stdio MCP tools sharing strict 1:1 TypeBox contracts and audit logs with `/v1/factory/*`.

## Requirements

- **Coordinator / Engine**: Node.js ≥ 20 (SQLite WAL via `better-sqlite3`).
- **Runner / Contributor CLI (`postbox`)**: Ships as a single compiled binary (`bun build --compile`) for macOS (`arm64`/`x64`), Linux (`x64`/`arm64`), and Windows (`x64`) — zero Node.js or SQLite runtime required on runner hosts.

## Quick Start

### 1. Server-First Software Factory (Recommended)

#### Bootstrap the central coordinator on Linux

```bash
npm ci

# 1. Initialize state dir (0700), secrets (0600), GitHub App, vault.key & /factory portal
node --import tsx src/cli/pool-coordinator.ts init \
  --state-dir /var/lib/postbox-factory \
  --coordinator-url https://factory.example.com \
  --repo my-org/my-repo \
  --github-app-id 123456 \
  --github-app-slug my-factory-bot \
  --github-private-key /etc/postbox/github-app.pem \
  --eligible-label postbox \
  --portal-github-client-id Iv1.exampleclientid \
  --portal-github-client-secret-file /etc/postbox/github-oauth.secret

# 2. Add additional repositories anytime
node --import tsx src/cli/pool-coordinator.ts repo add \
  --state-dir /var/lib/postbox-factory --repo my-org/ios-app --label postbox

# 3. Preview and install hardened systemd service
node --import tsx src/cli/pool-coordinator.ts service install \
  --state-dir /var/lib/postbox-factory --dry-run
node --import tsx src/cli/pool-coordinator.ts service install \
  --state-dir /var/lib/postbox-factory --unit-dir /etc/systemd/system --user postbox
```

Open `https://factory.example.com/factory` for team GitHub onboarding (`claudexord` accounts + vaulted keys) and `https://factory.example.com/mission-control` for live run supervision. Teammates can also contribute capped API keys via CLI (read privately from stdin):

```bash
postbox key add --provider glm --label "team-pool-1" --daily-budget-usd 25 --rpm-cap 60 \
  --coordinator https://factory.example.com
```

#### Enroll any host with custom `--capabilities`

```bash
# 1. Operator mints a role- & capability-scoped invite
postbox invite create \
  --repo my-org/ios-app \
  --roles dev,reviewer,qa \
  --capabilities macos,xcode,ios-sim \
  --max-slots 2 \
  --coordinator https://factory.example.com

# 2. On the target machine (Linux, macOS, GPU, or verifier host):
postbox join https://factory.example.com \
  --invite <INVITE_CODE> --slots 2 --capabilities macos,xcode,ios-sim
postbox preflight
postbox service install --start
```

For dedicated Linux verifier hosts running opt-in Verification Packs inside `systemd-run --user --scope` + `bubblewrap`, pass a trusted verifier installation config:

```bash
postbox up --verification-config /etc/postbox/verifier-installation.json
# or set POSTBOX_VERIFICATION_CONFIG_FILE=/etc/postbox/verifier-installation.json
```

#### Declarative placement & failover in `.postbox/crew.yaml`

```yaml
placement:
  rules:
    - id: ios-xcode
      match:
        labels: [ios]
        paths: ['ios/**']
        roles: [dev, qa]
      requireCapabilities: [macos, xcode, ios-sim]
    - id: custom-gpu
      match:
        labels: [gpu]
      requireCapabilities: [linux, cuda]

roles:
  worker:
    provider: claudexor
    model: claude/claude-sonnet-4-6
    failover:
      - provider: glm
        model: glm-4.7
      - provider: claudexor
        model: codex/gpt-5.4
```

#### Operate remotely without SSH (`postbox factory-mcp`)

Copy `operator.token` (`chmod 0600`) to your workstation and print an MCP config snippet (never echoes token bytes):

```bash
postbox factory-mcp \
  --coordinator https://factory.example.com \
  --credential-file ~/.postbox/factory-operator.token \
  --print-config
```

### 2. Standalone Local Engine & Web Mission Control

```bash
npm ci
POSTBOX_DB=./postbox.db AUTH_MODE=local npm start
# Web Mission Control: http://127.0.0.1:7000/mission-control
# HTTP API:            http://127.0.0.1:7000/v1
# MCP:                 stdio
```

- `AUTH_MODE=local` (default): single-user (`x-postbox-actor` HTTP header or `POSTBOX_ACTOR` env).
- `AUTH_MODE=multi`: bearer-authenticated multi-tenant mode (`node --import tsx src/index.ts provision <tenant> <display-name>`).

### 3. Optional Embedded BB Plugin Mode

Install [`bb-plugin-postbox/`](bb-plugin-postbox/) into BB for local zero-daemon Mission Control inside the BB sidebar:

```bash
npm ci
npm --prefix bb-plugin-postbox ci
npm run build:plugin-engine
bb plugin install ./bb-plugin-postbox
```

### 4. Building Standalone Runner Binaries

Build zero-Node binaries locally or via `.github/workflows/release-client.yml` on `v*` tags:

```bash
npm run build:client
node scripts/build-client-binary.mjs --compile --target bun-linux-x64
```

## Runner-Owned Delivery & Isolated Postbox Checks

Turnkey workers can return `delivery: "runner"` with a completed result and required checks. Postbox validates the slot, branch, base, and source files, commits the edits, then runs the artifact, independent review, verification, and publication pipeline on that unchanged candidate commit. Workers do not need write access to the shared Git directory.

To recover failed work, an operator can set `POSTBOX_RESCUE_SHA` to a full inspected commit ID. On the unchanged base, only a matching local rescue ref from the preceding attempt or the exact same task branch two attempts back (capped review followed by operator retry) is restored as edits. Normal reviewed rework takes precedence, no checks or verdicts carry over, and the pin should be removed after recovery.

For **egv/postbox** runners, opt in to the repository's isolated `test` check from a trusted installation (not a worker slot):

```sh
npm ci && npm ci --prefix bb-plugin-postbox
podman build -t localhost/postbox-checks:node22 -f scripts/postbox-checks.Containerfile .
export POSTBOX_CHECK_IMAGE=$(podman image inspect --format '{{.Id}}' localhost/postbox-checks:node22)
export POSTBOX_CHECK_DEPS_ROOT="$PWD"
# Optional: enable full-suite offline precheck for integrated QA assignments only (default OFF).
# export POSTBOX_QA_FULL_SUITE=1
postbox up
```

The runner copies matching preinstalled root and plugin dependencies into fresh worker, review, and QA slots. Review and QA independently repeat the isolated check against their assigned SHA before the read-only agent starts. Missing dependencies, unsupported check sets, or a failed verifier block publication. Mission Control displays bounded failure categories for authenticated viewers rather than raw provider output.

## Capabilities

| Area                                  | HTTP                                                              | MCP / CLI                                                                |
| ------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Factory Portal & Operator Control     | `GET /factory`, `/v1/factory/*`                                   | `postbox factory-mcp` (20 `factory_*` tools)                             |
| Key Vault & LLM Gateway               | `/v1/llm/:provider/*`, `/v1/factory/credentials*`                 | `postbox key add`, `factory_key_*`, `factory_account_*`                  |
| Mission Control & Pulse               | `GET /mission-control`, `/v1/crew/now`, `/runs/:id/board`         | `crew_status` / BB plugin RPCs                                           |
| Crew Orchestration & Decisions        | `/crew/runs*`, `/crew/runs/preflight`                             | `postbox_crew_*` (Class A/B/C, `P1/P2/P3`, Step-Back)                    |
| Shared GitHub Pipeline & Verification | `/v1/shared/*` (`questions/*`, `verification/*`, `invites`)       | `postbox_shared_*`, `postbox_pool_*`, `postbox up --verification-config` |
| Direct Messaging, Topics & Leases     | `/messages`, `/inbox`, `/topics/*`, `/requests`, `/reservations*` | `postbox_send`, `_subscribe`, `_request`, `_reserve`, `_heartbeat`       |

## Develop

```bash
npm run lint          # eslint + prettier
npm run typecheck     # tsc --noEmit (strict)
npm run build:client  # bundle standalone client & verify zero server/native deps
npm test              # vitest (unit / integration / contract)
```

## Additional Features & Specs

- **Independent Verification Design**: See [`docs/factory-verification-c1-c6-design.md`](docs/factory-verification-c1-c6-design.md), [`docs/factory-operations-d3-design.md`](docs/factory-operations-d3-design.md), and reference packs under [`verification-packs/`](verification-packs/).
- **Cross-Crew Coordination (Next — Spec 059)**: Approved architecture for Project Blackboard snapshots, bounded peer pacts (`CrossCrewArbiter`), `git merge-tree` probes, and `rebase_onto_peer` — see [`specs/059-cross-crew-coordination/`](specs/059-cross-crew-coordination/).
- **Advisor/Council Consultations (`031`)**: Configure `consultations` in `.postbox/crew.yaml` (see [`specs/031-advisor-council/quickstart.md`](specs/031-advisor-council/quickstart.md)). Requires `consultationHostId` on embedded engines; advice provenance is recorded without granting review/publication authority.
- **Owned Go Cache Pools (`025`)**: Opt-in via `POSTBOX_STORAGE_ROOT` and `POSTBOX_STORAGE_HOST_ID`; operator metadata recovery via `POST /v1/storage/reconcile` (`postbox_storage_reconcile`). See [`bb-plugin-postbox/README.md`](bb-plugin-postbox/README.md).

## License

Licensed under the **MIT + NO CLAUDE License (MITNC-1.0)** — see [`LICENSE`](LICENSE).
