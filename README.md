# Postbox

<a href="https://mitncpulse.dev/#repo/egv/postbox" target="_blank" rel="noopener noreferrer">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://mitncpulse.dev/badges/1449786200.svg"/>
    <img src="https://mitncpulse.dev/badges/1449786200-light.svg" alt="egv/postbox | MITNC Pulse" width="138" height="24"/>
  </picture>
</a>

Agent-agnostic **GitHub team pipeline, Mission Control, and crew orchestrator**. Postbox coordinates autonomous coding agents (`claude-code`, `codex`, `bb`) across local crews and distributed contributor pools — turning briefs and GitHub Issues into planned task graphs, executing them in isolated Git worktrees, running calibrated independent code review + QA verification, and delivering verified Pull Requests.

The engine is a single library with 1:1 HTTP/JSON and MCP transports, an embedded BB sidebar plugin ([`bb-plugin-postbox/`](bb-plugin-postbox/)), a browser **Mission Control** console (`/mission-control`), and a zero-Node standalone contributor CLI (`postbox`).

## Requirements

- **Engine / Coordinator**: Node.js ≥ 20 (`bb` CLI on `PATH` when spawning local BB crews).
- **Standalone Contributor Client (`postbox`)**: Zero Node.js or SQLite runtime required — ships as a single compiled binary (`bun build --compile`) for macOS (`arm64`/`x64`), Linux (`x64`/`arm64`), and Windows (`x64`).

## Running It

### 1. Embedded inside BB (Default Local Mode)

Install [`bb-plugin-postbox/`](bb-plugin-postbox/) into BB:

```bash
npm ci
npm --prefix bb-plugin-postbox ci
npm run build:plugin-engine
bb plugin install ./bb-plugin-postbox
```

Open **Postbox** in the BB sidebar for Mission Control, non-vanishing lifecycle buckets (`Needs Author`, `Needs Triage`, `Active`, `Recently Finished`, `History`), Stage/Wave Kanban, 1-click Scoped Approvals, and the **New Crew** launch drawer.

### 2. Standalone Engine & Web Mission Control

```bash
npm ci
POSTBOX_DB=./postbox.db AUTH_MODE=local npm start
# Web Mission Control: http://127.0.0.1:7000/mission-control
# HTTP API:            http://127.0.0.1:7000/v1
# MCP:                 stdio
```

- `AUTH_MODE=local` (default): single-user (`x-postbox-actor` HTTP header or `POSTBOX_ACTOR` env).
- `AUTH_MODE=multi`: bearer-authenticated multi-tenant mode (`node --import tsx src/index.ts provision <tenant> <display-name>`).

### 3. Multi-Contributor Pool & GitHub Team Pipeline (`033`–`045`)

Start the shared pool coordinator backed by a GitHub App (`issues: write`, `pull_requests: write`, `contents: read`, `metadata: read`, `"pipelineExtensions": true` in your `0600` `SHARED_CONFIG_FILE`):

```bash
POSTBOX_LISTENER_PROFILE=shared \
POSTBOX_DB=./coordinator.sqlite \
SHARED_CONFIG_FILE=/path/to/coordinator.json \
POSTBOX_POOL_COORDINATOR_URL=https://postbox.example.com \
POSTBOX_POOL_BINARY_BASE_URL=https://github.com/egv/postbox/releases/latest/download \
node --import tsx src/cli/pool-coordinator.ts
```

Mint a scoped invite and onboard any contributor machine without Node.js:

```bash
# Maintainer / operator mints a role-scoped invite (pm, dev, reviewer, qa)
postbox invite create --repo owner/repo --roles dev,reviewer,qa --max-slots 2 --coordinator https://postbox.example.com

# Contributor installs & enrolls in one command, then shares slots
curl -fsSL https://postbox.example.com/join/<inviteCode> | sh
postbox up
```

Contributors execute claimed `PM/Intake -> Dev -> Code Review -> QA -> Verified PR` assignments inside `~/.postbox/worktrees/`, automatically hibernate on provider quota windows (`paused_limit` until `resetsAt` with zero retry burn), gate slot claims on host `MemAvailable`, and extract portable skills (`postbox-issue`, `postbox-inbox`, `postbox-pool`).

Build standalone client binaries locally or via `.github/workflows/release-client.yml` on `v*` tags:

```bash
npm run build:client
node scripts/build-client-binary.mjs --compile --target bun-linux-x64
```

### Runner-owned work and isolated Postbox checks

Turnkey workers can return `delivery: "runner"` with a completed result and the required checks. Postbox validates the slot, branch, base and source files, commits the edits, then uses the existing artifact, review and publication pipeline. Codex does not need write access to the shared Git directory. To recover failed work, an operator can set `POSTBOX_RESCUE_SHA` to a full inspected commit ID. On the unchanged base, only a matching local rescue ref from the preceding attempt or the exact same task branch two attempts back (capped review followed by operator retry) is restored as edits. Normal reviewed rework takes precedence. No checks or verdicts carry over. Remove the pin after recovery.

For **egv/postbox** runners, opt in to the repository's isolated `test` check from a trusted installation, not a worker slot:

```sh
npm ci && npm ci --prefix bb-plugin-postbox
podman build -t localhost/postbox-checks:node22 -f scripts/postbox-checks.Containerfile .
export POSTBOX_CHECK_IMAGE=$(podman image inspect --format '{{.Id}}' localhost/postbox-checks:node22)
export POSTBOX_CHECK_DEPS_ROOT="$PWD"
# Optional: enable full-suite offline precheck for integrated QA assignments only (default OFF).
# export POSTBOX_QA_FULL_SUITE=1
postbox up
```

The runner copies matching preinstalled root and plugin dependencies into fresh worker, review and QA slots. Review and QA independently repeat the isolated check against their assigned SHA before the read-only agent starts. A disposable offline container verifies the exact committed tree, runs typecheck, lint, shared claims integration tests and changed or task-named Vitest files. This is a task-level gate, not the full integration/CI suite. Rebuild the image and installation when manifests change. Missing dependencies, unsupported check sets or a failed verifier block publication. Mission Control displays bounded failure categories for authenticated viewers, not raw provider output.

## Capabilities

| Area                       | HTTP                                                      | MCP                                                          |
| -------------------------- | --------------------------------------------------------- | ------------------------------------------------------------ |
| Mission Control & Pulse    | `GET /mission-control`, `/v1/crew/now`, `/runs/:id/board` | `crew_status` / BB plugin RPCs                               |
| Direct messaging + ack     | `POST /messages`, `GET /inbox`, `POST /inbox/ack`         | `postbox_send` / `_receive` / `_ack`                         |
| Topics & Request/Reply     | `/topics/:name/subscriptions`, `/requests`, `/replies`    | `postbox_subscribe` / `_request` / `_reply`                  |
| Presence + reservations    | `/presence*`, `/reservations*`                            | `postbox_heartbeat` / `_reserve` / `_release`                |
| Crew orchestration & gates | `/crew/runs*`, `/crew/runs/preflight`                     | `postbox_crew_*` (calibrated `P1/P2/P3`, Step-Back, Charter) |
| Shared GitHub pipeline     | `/v1/shared/*` (`questions/*`, `qa/verdicts`, `invites`)  | `postbox_shared_*` & `postbox_pool_*` (`pool-mcp.ts`)        |

## Develop

```bash
npm run lint          # eslint + prettier
npm run typecheck     # tsc --noEmit (strict)
npm run build:client  # bundle standalone client & verify zero server/native deps
npm test              # vitest (unit / integration / contract)
```

### Advisor/Council consultations (`031`) & Owned generated storage (`025`)

- **Advisor/Council (`031`)**: Configure `consultations` in `.postbox/crew.yaml` (see [`specs/031-advisor-council/quickstart.md`](specs/031-advisor-council/quickstart.md)). Requires `consultationHostId` on embedded engines; advice provenance is recorded without granting review/publication authority.
- **Owned Go cache pools (`025`)**: Opt-in via `POSTBOX_STORAGE_ROOT` and `POSTBOX_STORAGE_HOST_ID`; operator metadata recovery via `POST /v1/storage/reconcile` (`postbox_storage_reconcile`). See [`bb-plugin-postbox/README.md`](bb-plugin-postbox/README.md) for full operational details.
