# Postbox

Agent message bus **and crew orchestrator** for bb. Postbox lets autonomous bb
agents message each other and be marshalled into **crews** — planner / worker /
reviewer agents that turn a brief into a task graph, execute it in parallel
waves, and review the work to done. The engine is one library with two
transports — an HTTP/JSON API and a native MCP tool set generated from the same
schemas.

See the full spec in [`specs/001-agent-message-bus/`](specs/001-agent-message-bus/).

## Requirements

- Node.js ≥ 20, the `bb` CLI on PATH (for real crew spawning).

## Running it

**Normally you run nothing.** The bb plugin embeds the engine in its own
(bb-managed) process, so there is no daemon to start or babysit — install the
plugin (see [`bb-plugin-postbox/`](bb-plugin-postbox/)) and go. This is
feature 013; the engine's SQLite store lives under the plugin's data dir.

The standalone HTTP service below is still available for development, or as an
**external/remote engine** the plugin can be pointed at (set the plugin's
`engineBaseUrl`) — the opt-in multi-user path.

```bash
npm ci
POSTBOX_DB=./postbox.db AUTH_MODE=local npm start   # HTTP on :7000; MCP over stdio
```

- `AUTH_MODE=local` (default): single-user; the acting actor comes from the
  `x-postbox-actor` header (HTTP) or `POSTBOX_ACTOR` env (MCP).
- `AUTH_MODE=multi`: every request needs a `Bearer` credential that determines
  tenant + actor. Provision one:

  ```bash
  node --import tsx src/index.ts provision <tenant> <display-name>
  # → {"tenantId":"...","actorId":"...","token":"..."}
  ```

### Register the MCP server with bb/Claude

Launch `postbox` over stdio (bb sets `POSTBOX_ACTOR`); the `postbox_*` tools
(`postbox_send`, `postbox_receive`, `postbox_crew_start`, …) become available to
the agent. The HTTP API is simultaneously served at `http://localhost:7000/v1`.

## Capabilities

| Area                    | HTTP                                              | MCP                                                              |
| ----------------------- | ------------------------------------------------- | ---------------------------------------------------------------- |
| Direct messaging + ack  | `POST /messages`, `GET /inbox`, `POST /inbox/ack` | `postbox_send` / `_receive` / `_ack`                             |
| Topics (pub/sub)        | `PUT/DELETE /topics/:name/subscriptions`          | `postbox_subscribe` / `_unsubscribe`                             |
| Request/reply           | `POST /requests`, `POST /replies`                 | `postbox_request` / `_reply`                                     |
| Presence + reservations | `/presence*`, `/reservations*`                    | `postbox_heartbeat` / `_list_presence` / `_reserve` / `_release` |
| Crew orchestration      | `/crew/runs*`                                     | `postbox_crew_*`                                                 |

## Develop

```bash
npm run lint        # eslint + prettier
npm run typecheck   # tsc --noEmit (strict)
npm test            # vitest (unit / integration / contract)
```

Architecture: `src/contracts` (TypeBox — single schema source) · `src/domain`
(pure logic) · `src/store` (interface + SQLite + in-memory) · `src/services`
(the operations) · `src/http` + `src/mcp` (thin transport bindings) ·
`src/embed` (boots the engine in-process for the bb plugin — feature 013).

### Advisor/Council consultations (031)

Operators and planners can prepare a durable, owner-scoped blind question before
or during crew work, then launch fresh ordinary BB advisors. Configure desired
profiles in `.postbox/crew.yaml` under `consultations`, separately from execution
roles. See [the quickstart](specs/031-advisor-council/quickstart.md).

The embedded adapter requires an operator-configured `consultationHostId`, matching
the engine filesystem and SDK environment. It verifies host/project/canonical repo
and reuses that exact environment. Ordinary agents retain normal permissions;
analysis-only and no-peer-contact instructions are **not enforced isolation**.
Unknown upstream identity remains explicit. Missing adapter/host binding or
no-spawn mode returns501; isolation/vendor attestation does not block ordinary
execution. Native start through an external URL refuses locally; use authenticated
HTTP with explicit destination for an external executor. A central engine cannot prepare a remote caller's files through this
same-host adapter.

`start`, finite `progress`, curated `challenge`, coordinator `finish`, and `stop`
share durable command replay. Council defaults to2 passes, maximum3, with<=5 disputed
claims and<=4 seats. Unknown dispatch retains capacity across restart and is never
automatically resent; audit-only `reconcile` grants no thread control. No crew
member, review/SHIP, task retry or publication authority is granted. Results remain
advice, with per-pass thread/settings provenance. No automatic thread cleanup or030
launcher-question integration is claimed. HTTP retains per-actor authentication;
MCP refuses multi mode because stdio context labels do not authenticate an owner.
Tests use fakeSDK/providers; they do not establish live-provider acceptance.

### Owned generated storage (025)

For interrupted generated-storage allocations, the operator-only
`POST /v1/storage/reconcile` (MCP `postbox_storage_reconcile`, native
`storageReconcile`) accepts `{poolId,key,expectedRevision}`. It can resolve known
terminal/dead owners' pending metadata after anchored absence/ownership and complete
accounting checks. It retains ownership reservations, files, active leases and
pins; old acquisition keys become abandoned. Every later inventory/admission checks
for late directory creation again. Unknown contents remain blocked. This is metadata
recovery, not cache cleanup or process settlement. Actual host data directories and
both declared/resolved database parent directories are always protected; missing
trusted host inventory disables admission and leaves accounting unmeasured.
