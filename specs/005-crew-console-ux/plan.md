# Plan 005 — Crew Console UX (readable list, chat-first run view)

Spec: [spec.md](./spec.md) · Tasks: [tasks.md](./tasks.md)

> Reverse-engineered from the shipped code — this plan documents the design **as
> actually built**, not a forward proposal. It is a documentation artifact; no
> implementation code or tests were changed to produce it.

## Goal

Make the Postbox panel usable on a phone. Three jobs: tell runs apart and read
their status without wasting width (FR-001, FR-002, FR-003); make a run read and
behave like a messenger thread — conversation fills the view, controls are
compact icons, and a bottom composer steers the crew (FR-004, FR-005); and drop
the now-obsolete Inbox tab (FR-006).

## Approach

One small engine change (a derived `title` on the run summary) plus a focused
rewrite of the plugin's list and detail surfaces. No new abstractions: the run
view reuses the existing 004 conversation/activity feed and the existing
steer/guidance endpoint; the status model is pure presentation over the run
`state` the summary already carries. Work splits into **engine-first** (the
`title` contract + derivation + unit test) then **plugin** (list grouping/dots,
chat-first detail, bottom composer, Inbox/RPC removal), so the list can render
readable titles without a second fetch per run.

### Contract change — `CrewRunSummary.title` (FR-001)

`CrewRunSummarySchema` (`src/contracts/crew.ts`) gains a required
`title: Type.String()` field, placed right after `id` and before `state`. This
is the only change to the engine's activity/contract model (the 004 non-goal
boundary): the list item now carries its own human-readable name so the panel
renders the list from `GET /crew/runs` alone — no per-run detail fetch.

`CrewRunSummary` is `Static<typeof CrewRunSummarySchema>`, so the plugin's
`RunSummary` type (mirrored in `bb-plugin-postbox`) picks up `title` without a
hand-written duplicate drifting.

### Title derivation rule (FR-001)

A pure exported helper `deriveRunTitle(brief, runId)` in `src/services/crew.ts`,
kept exported so the unit test can exercise it directly:

- Split the brief on `\n`, trim each line, take the **first non-empty** line.
- If none (empty/whitespace brief), fall back to `` `run ${runId.slice(-6)}` ``
  — a short, stable id suffix.
- If the first line is ≤ `RUN_TITLE_MAX` (60) chars, return it verbatim.
- Otherwise return the first 59 chars (`trimEnd`-ed) plus a single-char ellipsis
  `…`, so the result is exactly 60 chars wide.

`listRuns` (`CrewService`) sets `title: deriveRunTitle(run.brief, run.id)` on
each summary alongside the existing `counts`. The run's `brief` is already stored
on `CrewRun`, so no new persistence is needed — the title is derived on read,
not stored, which keeps it a presentation concern and avoids a migration.

### Status model — dot + count (FR-002)

The run **list** replaces the wide text state chip with a `StatusDot`
(`bb-plugin-postbox/app.tsx`): a `size-2.5` rounded span whose color is a pure
function of `state` —

| state | color |
| --- | --- |
| `done` | green (`bg-green-500`) |
| `executing` / `planning` / `reviewing` | blue (`bg-blue-500`, the default) |
| `paused` | amber (`bg-amber-500`) |
| `failed` | red (`bg-destructive`) |
| `stopped` | grey (`bg-muted-foreground`) |

The dot carries `role="img"` + `aria-label={state}` + `title={state}` so the
textual state stays available to assistive tech and on hover. Next to it the row
shows the compact `shipped/total` count (`run.counts.shipped`/`counts.tasks`).
The full textual `StateChip` is **retained inside the run detail header**, per
FR-002's "may remain inside the run detail".

### Grouping model (FR-003)

`groupRuns(runs)` partitions by a `WORKING_STATES` set
(`planning`, `executing`, `reviewing`, `paused`); everything else
(`done`, `stopped`, `failed`) is Finished. Within each group runs sort
**newest-first** by `createdAt.localeCompare` (descending — ULID/ISO timestamps
sort lexically). The result is `[Working, Finished]` with empty groups filtered
out, so a header only appears when its group is non-empty. Each group renders as
a `Section` (uppercase label) wrapping a bordered `ul` of `RunRow`s.

### Chat-first run detail (FR-004)

`RunDetailView` is a `flex h-full min-h-0 flex-col` column:

1. **One header row** (`shrink-0`): a back `IconControl`, the current
   `StateChip`, the run id (mono, truncated), then a cluster of compact
   `IconControl` buttons — Pause, Resume, Cancel, and a details toggle. Each
   `IconControl` is an icon-only button carrying an accessible `label` used as
   both `aria-label` and tooltip `title` (FR-004's "accessible labels/tooltips").
   Pause/Cancel disable when the run is terminal or an action is in flight;
   Resume enables only when `state === "paused"`.
2. **The conversation** (`min-h-0 flex-1 overflow-y-auto`): the 004
   `Conversation` component is the primary surface and takes all remaining
   height.
3. **Optional details drawer** (`showDetails`, `shrink-0`, capped height): the
   former always-visible Tasks/Members/Summary panels, now collapsed behind the
   header toggle so they don't crowd the chat.
4. **The composer** pinned at the bottom (see FR-005).

The large stacked text buttons that previously sat above the conversation are
**deleted** — replaced by the icon cluster (constitution: delete old code rather
than keep both).

### Bottom composer = steer (FR-005)

A `Composer` component is pinned at the bottom (`shrink-0`) as a chat-style
input + send `IconButton`. Submitting trims the text and, when non-empty, calls
`onSend(guidance)`, which `RunDetailView` wires to
`rpc.call("steerRun", { runId, guidance })` — the **existing** steer path. No new
engine endpoint: `steerRun` posts to `POST /crew/runs/:id/guidance`
(`src/http/routes/crew.ts`), which calls `CrewService.steer`, appending a
`kind: 'guidance'` activity entry (summary "sent guidance to the crew", detail =
the note). That entry then shows up in the same 004 timeline the conversation
renders, so the operator's message appears inline and the coordinator accounts
for it on its next tick.

The composer is **disabled with a hint** when the run is terminal
(`TERMINAL.has(state)`): the input placeholder switches to "Run ended — steering
disabled" and a sub-line explains steering is no longer possible. Busy
(in-flight action) also disables send to prevent double-submits.

### Inbox removal = migration strategy (FR-006)

The obsolete per-actor Inbox browser is **deleted**, not hidden:

- **Plugin UI** (`app.tsx`): the `InboxView` component and the Inbox tab are
  removed. `PostboxPage` reduces to two surfaces — the run list (with a Settings
  icon) and the run detail — selected by `openRun`/`showSettings` state rather
  than a tab bar.
- **Plugin RPCs** (`server.ts`): `listActors` and `getInbox` are dropped from
  `rpcContract`, their handlers removed, and any now-unused actor/inbox response
  types deleted with them.
- **Engine untouched.** `GET /actors` and `GET /actors/:id/inbox` remain in the
  engine (001/002); the panel simply stops calling them. This is the whole
  "migration": no data moves, no schema changes — a client-side surface is
  retired while the server endpoints stay for any other consumer.

### Design-element → FR map

| Element (as built) | FR |
| --- | --- |
| `CrewRunSummary.title` contract field + `deriveRunTitle` + `listRuns` wiring + `crew-title` unit test | FR-001 |
| `StatusDot` color-by-state + `shipped/total` count in the list; `StateChip` kept in detail header | FR-002 |
| `groupRuns` Working/Finished split, newest-first, empty groups omitted, `Section` headers | FR-003 |
| Chat-first `RunDetailView`: single header row of `IconControl`s, conversation fills height, collapsible details drawer | FR-004 |
| `Composer` pinned bottom → `steerRun` → `/crew/runs/:id/guidance` → `guidance` activity entry; disabled+hint when terminal | FR-005 |
| Delete `InboxView` + Inbox tab (`app.tsx`); drop `listActors`/`getInbox` + types (`server.ts`); engine endpoints retained | FR-006 |

## Testing strategy

- **Unit** (`tests/unit/crew-title.test.ts`): `deriveRunTitle` covers first
  non-empty line, leading blank lines + trimming, long-line truncation to exactly
  60 chars with `…`, exact-max-length passthrough, and the empty/whitespace →
  `run <id-suffix>` fallback.
- **Build/typecheck**: `npm run build` (engine) and `cd bb-plugin-postbox &&
  npx tsc --noEmit` (plugin) prove the `title` contract and the dropped
  RPCs/types are consistent end-to-end.
- **Live acceptance** (manual, per spec): the list shows readable titles, a
  status dot, and Working/Finished groups; the run view is chat-first with icon
  controls and a bottom composer that adds an operator guidance entry; no Inbox
  tab remains and 002/004 reads still work.

## Acceptance (from spec)

- The list shows readable titles, a status dot, and Working/Finished groups.
- The run view is chat-first with icon controls and a bottom composer that steers
  the crew (typing a note adds an operator guidance entry to the timeline).
- No Inbox tab remains; the plugin builds clean and features 002/004 reads still
  work.
- `npm run build`, `npm test`, `npm run lint`, and
  `cd bb-plugin-postbox && npx tsc --noEmit` are all green.
