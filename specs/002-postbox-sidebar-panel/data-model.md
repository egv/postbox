# Phase 1 Data Model: Postbox Sidebar Panel

This feature owns no domain data. It (A) adds read-only projections over feature
001's entities, exposed by new engine endpoints, and (B) persists only plugin
settings. All displayed data is fetched live from the engine.

## A. Engine read shapes (new, additive)

Returned by the new 001 read endpoints (contracts/engine-reads.openapi.yaml).
These are projections over existing 001 entities (`CrewRun`, `Actor`,
`Message`/`Delivery`); no new tables.

### CrewRunSummary
A list item for the run list. Fields: `id`, `state` (`planning` | `executing` |
`reviewing` | `paused` | `done` | `stopped` | `failed`), `createdAt`, and
`counts` (`{ tasks, shipped, needsHuman, failed, blocked }`) derived from the
run's tasks. Full run detail continues to come from the existing
`GET /crew/runs/{id}` (`CrewRunView` from 001).

### ActorSummary
A list item for the actor picker. Fields: `id`, `displayName`, `kind`
(`agent` | `human`).

### InboxItemView
A row in the per-actor inbox browser. Fields: `deliveryId`, `messageId`,
`senderActorId`, `type` (`message` | `request` | `reply` | `event`),
`bodyPreview` (string, truncated), `state` (`pending` | `acknowledged` |
`aged_out`), `createdAt`. A detail fetch returns the full `body`.

## New `Store` methods (read-only, tenant-scoped)

- `listCrewRuns(tenantId): CrewRun[]` — newest-first; summaries computed in the
  service from each run's tasks.
- `listActors(tenantId): Actor[]`.
- `listInboxForActor(tenantId, actorId, limit): InboxEntry[]` — all delivery
  states for the actor, newest-first, bounded by `limit`. (Distinct from the
  existing `listPendingInbox`, which is caller-scoped and pending-only.)

**Validation / rules**

- All three filter by `tenantId` (from the credential in multi mode; default
  tenant in local) — never a caller-supplied tenant (FR-012, inherited from 001).
- `GET /actors/{actorId}/inbox` for an actor outside the tenant returns an empty
  list / not-found, never another tenant's data.
- No write path; existing 001 operations and their responses are untouched
  (SC-008).

## B. Plugin-owned state

### PluginSettings
Persisted by the plugin via the SDK settings surface.

- `engineBaseUrl: string` — default the engine's local loopback base URL.
- `engineToken: string` (**secret**, server-only) — used only in multi mode;
  never sent to the frontend, never logged.

### View-models (frontend, transient — not persisted)

- **RunListItem** ← `CrewRunSummary`.
- **RunDetailVM** ← `CrewRunView` (tasks, members, reviews) from
  `GET /crew/runs/{id}`; members carry `bbThreadId` for the thread link.
- **InboxVM** ← `ActorSummary[]` + `InboxItemView[]`.
- **ConnectionStatus** — `connected` | `unreachable` | `unauthorized`, derived
  from proxy responses, driving the explicit states in FR-013.

## State / lifecycle

The panel is read-plus-control; it holds no durable state beyond settings. The
only transitions it triggers are the existing 001 crew controls (pause → resume,
cancel, steer) via the proxy; the run-state machine itself lives in 001.
