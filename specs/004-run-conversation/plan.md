# Plan 004 — Run Conversation (human-readable crew timeline)

Spec: [spec.md](./spec.md) · Tasks: [tasks.md](./tasks.md)

> Reverse-engineered from the shipped code. The spec is narrative (no numbered
> FRs); this plan references its three "What we built" items as **W1–W3**, its
> two **Decisions** as D-engine / D-append, and its **Acceptance** bullets. Those
> labels are reused in [tasks.md](./tasks.md).

## Goal

Give a crew run a readable narrative. The 002 panel showed only current state
(task graph + member list) — "you could see there is a run with some agents but
not what happened." Add an **append-only activity timeline** the engine records
at every protocol transition, serve it chronologically, and render it in the
panel as a group chat (pi-messages reference) where each agent is clickable
through to its real bb thread. Current state and the 002 reads are untouched
(**D-append**); the narrative is a deterministic engine side effect, never agent
chat (**D-engine**).

## Approach

Three thin layers over the existing crew surface, no new abstractions:

1. a new value type + `crew_activity` table + two store methods (append / list);
2. a private `recordActivity` helper in `CrewService` called from the
   transitions the engine already handles, plus a `listActivity` read and one
   HTTP route;
3. a `Conversation` view in the plugin that polls the activity endpoint and
   renders role-colored chat bubbles, reusing the panel's existing poll.

Nothing in the task/member/run state machines changes; the timeline is purely
additive.

### Data-model changes

**`CrewActivityEvent` + `CrewActivityKind`** (`src/domain/types.ts`). The event
is a flat record: `id`, `tenantId`, `crewRunId`, `kind`, `actorId` (the
member/operator who caused it, `null` for system events), `role`
(`planner | worker | reviewer | operator | system` — for display + grouping),
`taskId` (when the event concerns a task), `summary` (a ready-to-render
sentence), `detail` (longer free text — plan list, review feedback, guidance,
brief — or `null`), `createdAt`. `CrewActivityKind` is a closed string union of
the **13** meaningful transitions (the event taxonomy):

| kind | recorded when | role | detail |
| --- | --- | --- | --- |
| `run_started` | operator starts the run | operator | the brief |
| `member_joined` | a member is spawned (thread assigned) | that role | — |
| `plan_submitted` | planner's plan accepted | planner | bulleted task list w/ deps |
| `task_claimed` | a worker claims a ready task | worker | task description |
| `task_completed` | worker reports `completed` | worker | — |
| `task_failed` | worker reports `failed` | worker | — |
| `review` | reviewer records a verdict | reviewer | review feedback |
| `guidance` | operator steers the crew | operator | the guidance text |
| `run_paused` | operator pauses | operator | — |
| `run_resumed` | operator resumes | operator | — |
| `run_cancelled` | operator cancels | operator | — |
| `member_dead` | a member is reaped, task re-queued | that member's role | — |
| `run_complete` | run reaches `done` | system | — |

`task_completed`/`task_failed` are one `recordActivity` call keyed off the
reported outcome; `review` carries the raw `SHIP | NEEDS_WORK | MAJOR_RETHINK`
decision and a human verdict phrase in the summary.

**`crew_activity` table** (`src/store/sqlite/schema.ts`):

```sql
CREATE TABLE IF NOT EXISTS crew_activity (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, crew_run_id TEXT NOT NULL,
  kind TEXT NOT NULL, actor_id TEXT, role TEXT, task_id TEXT,
  summary TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_crew_activity_run ON crew_activity(crew_run_id, id);
```

`actor_id`, `role`, `task_id`, `detail` are nullable (system/run-level events).
The composite index `(crew_run_id, id)` serves the only query — a run's feed in
`id` order — directly. The memory store (`src/store/memory.ts`) keeps a single
`crewActivity: CrewActivityEvent[]` appended in order; no index needed.

### ULID monotonic-ordering decision (W1)

The timeline's whole value is reading **in order**, and several entries are
recorded within the same millisecond (e.g. three `member_joined` at spawn, or
`plan_submitted` immediately followed by `task_claimed`). A wall-clock
`created_at` cannot disambiguate same-ms inserts. So the activity `id` is a
**monotonic ULID** from a single `monotonicFactory()` instance held on
`CrewService` (`nextActivityId`): ULIDs are time-sortable, and the monotonic
factory guarantees strictly increasing ids even inside one millisecond.
Chronological order is therefore **`ORDER BY id ASC`** — no secondary sort key,
no reliance on `created_at` resolution. The sqlite read documents this
("id is a ULID, so ascending id order is chronological insertion order"); the
memory store preserves append order natively.

### Engine-records-not-agents + append-only (D-engine, D-append)

- **D-engine:** entries are a deterministic side effect of the protocol
  operations `CrewService` already performs (`start`, `spawnMember`,
  `submitPlan`, `claimTask`, `reportOutcome`, `submitReview`, `steer`, `pause`,
  `resume`, `cancel`, the dead-member reaper, and run completion). The narrative
  is always accurate and costs zero agent tokens — we never ask agents to post
  chat messages.
- **D-append:** `recordActivity` only inserts into `crew_activity`. It touches
  no task/member/run row and no 002 read path. The feature is purely additive;
  removing the table would leave 001–003 behavior byte-identical.

### The activity contract / endpoint (W1)

A single read method `CrewService.listActivity(caller, runId)` — it
`requireRun`s (tenant-scoped auth, same as every other crew read) and returns
`store.listCrewActivity(run.id)`. Exposed as **`GET /crew/runs/:id/activity`**
(`src/http/routes/crew.ts`), returning the `CrewActivityEvent[]` as-is in
chronological order. No pagination: a run's feed is bounded by its transition
count and read whole by the panel's poll.

### Plugin rendering approach (W2, W3)

- **Bridge** (`bb-plugin-postbox/server.ts`): an `ActivityItem` type mirroring
  `CrewActivityEvent`, and a `getActivity({ runId })` RPC that fetches
  `/crew/runs/:id/activity`.
- **Conversation view** (`bb-plugin-postbox/app.tsx`): `Conversation` polls
  `getActivity` via the panel's existing `usePoll` (≤3s, only when the detail is
  active) and auto-scrolls to the newest entry. Each event is a `ChatBubble`:
  - `roleMeta(role)` maps role → label / avatar initial / accent color
    (Planner indigo, Worker blue, Reviewer purple, You=operator green,
    System muted).
  - **operator** entries (`role === "operator"`) render right-aligned, like
    your own messages; **system/run-level** entries (`role === "system"` or
    `null`) render as a centered pill note.
  - `detail`, when present, is an expandable `<pre>` (plan list, review
    feedback, guidance, brief).
- **Click an agent → bb thread** (W3): `RunDetailView` builds
  `threadFor(actorId)` from the run's member list (`member.bbThreadId`) and an
  `openThread` callback that calls
  `useBbNavigate().toThread(threadId, { split: true })`. Chat authors and member
  rows are buttons wired to it; non-resolvable authors (system, or member with
  no thread yet) are non-clickable.

### Contracts touched

- `src/http/routes/crew.ts`: add the `GET /crew/runs/:id/activity` route.
- `src/store/store.ts`: add `insertCrewActivity` / `listCrewActivity` to the
  `Store` interface.
- `bb-plugin-postbox/server.ts`: `ActivityItem` type + `getActivity` RPC.

No existing contract/schema changes — the timeline rides on new surface only.

## Testing strategy

`tests/integration/crew.activity.test.ts`:

- Drive a real run start → plan → claim → completed → review through the
  services and assert the feed's **kinds are ordered** (`run_started` first,
  `plan_submitted` before `task_claimed` before `task_completed` before
  `review`), that entries carry **who + a readable sentence + detail** (plan
  lists the task, claim names the task and actor, review shows the decision and
  feedback), and that planner+worker+reviewer each produced a `member_joined`.
- Hit **`GET /v1/crew/runs/:id/activity`** over HTTP and assert `200`, first
  kind `run_started`, and a `member_joined` present.

Verified live with the fake spawner driving a run to a "run complete" note.

## Acceptance (from spec)

- Driving a run through the engine produces an ordered, readable feed ending in
  a `run_complete` note (fake spawner + `crew.activity.test.ts`).
- The panel shows the run as a chat and opens an agent's bb thread on click.
- Append-only: 002 current-state reads and 001–003 behavior are unchanged.
- `npm run build`, `npm test`, `npm run lint`, and
  `cd bb-plugin-postbox && npx tsc --noEmit` are all green.
