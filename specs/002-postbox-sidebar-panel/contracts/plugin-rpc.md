# Plugin RPC contract (frontend ↔ plugin server)

The panel frontend calls **only** these typed RPC methods on the plugin server
(`bb.server`). The server is the sole holder of `engineBaseUrl` + the secret
`engineToken`; it adds the bearer header server-side and calls the engine HTTP
API. No engine URL or token ever reaches the frontend (SC-005). Every method
returns either the typed result or a typed `ConnectionError`
(`unreachable` | `unauthorized` | `engineError`) so the panel can render explicit
states (FR-013) instead of throwing.

## Reads (poll targets)

| RPC | → Engine call | Returns |
|-----|---------------|---------|
| `listRuns()` | `GET /crew/runs` | `CrewRunSummary[]` |
| `getRun(runId)` | `GET /crew/runs/{id}` | `CrewRunView` (tasks, members w/ `bbThreadId`, reviews, summary) |
| `listActors()` | `GET /actors` | `ActorSummary[]` |
| `getInbox(actorId, limit?)` | `GET /actors/{actorId}/inbox` | `InboxItemView[]` |

## Controls (US2)

| RPC | → Engine call | Notes |
|-----|---------------|-------|
| `pauseRun(runId)` | `POST /crew/runs/{id}/pause` | — |
| `resumeRun(runId)` | `POST /crew/runs/{id}/resume` | — |
| `cancelRun(runId)` | `POST /crew/runs/{id}/cancel` | frontend confirms first |
| `steerRun(runId, guidance)` | `POST /crew/runs/{id}/guidance` | `guidance` non-empty |

## Settings surface (server-only)

- `engineBaseUrl: string` — configurable; defaults to the engine's local
  loopback base URL.
- `engineToken: string` — **secret**, server-only; used only when the engine is
  in multi mode. Never included in any RPC response.

## Rules

- The frontend passes **no** credentials and **no** base URL — only operation
  arguments (`runId`, `actorId`, `guidance`, `limit`).
- The server validates/narrows arguments at the boundary (treat frontend input
  as untrusted), bounds `limit`, and returns bounded output.
- RPC results are projections suitable for display; the server does not forward
  the raw `engineToken` or internal error details to the client (map to
  `ConnectionError` codes + a safe message).
- Controls are the only state-changing calls; all reads are side-effect free.
