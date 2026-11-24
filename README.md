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

### Advisor/Council preparation (031)

Consultation preparation is available to operators and planners before or during
crew work. `POST /v1/consultations/prepare` and
`postbox_consultation_prepare` retain an owner-scoped blind problem packet,
source attestations and requested roster. The separate optional
`consultations` block in `.postbox/crew.yaml` configures advisor profiles and
presets without adding execution roles. See
[the 031 quickstart](specs/031-advisor-council/quickstart.md).

At SDK0.6.132, **actual advisor execution is unsupported**: `start` returns501
`CONSULTATION_UNSUPPORTED` before any thread, actor or crew is created. Prompt
text and selection of Postbox tools cannot enforce a session-wide read-only
boundary. Provider grouping also cannot prove model-family/vendor independence.
The production catalog therefore reports unknown metadata. Pure bounded Council
helpers accept supplied analysis, with `actualRoster:[]` and
`executionVerified:false`; their tests do not establish real provider execution.
HTTP supports existing per-actor bearer authentication. Consultation MCP refuses
multi mode because shipped stdio context labels do not authenticate an owner.
No030 launcher-question or installed-control integration is claimed.
