# Tasks 005 — Crew Console UX (readable list, chat-first run view)

Dependency-ordered, FR-referenced, reconstructed from the shipped code. Each task
names the files it touched and is independently reviewable. Engine work precedes
plugin work so the list can render titles from `GET /crew/runs` alone.

> Constitution: no `interface{}`/`any`, no `time.Sleep`, keep it simple, delete
> old code rather than versioning it. No commits/branches/PRs — leave work in the
> checkout for operator review.

## T0 — docs (spec-kit artifacts) · no FR (process)
Write `specs/005-crew-console-ux/plan.md` and
`specs/005-crew-console-ux/tasks.md` (this file), reverse-engineered from the
shipped code so they mirror the real units of work and reference the FRs.
**Depends on:** —

## T1 — engine: `title` on the run-summary contract · FR-001
Add a required `title: Type.String()` to `CrewRunSummarySchema` in
`src/contracts/crew.ts` (placed after `id`, before `state`). `CrewRunSummary` is
inferred from the schema, so the type gains `title` automatically.
**Depends on:** T0

## T2 — engine: title derivation + `listRuns` wiring · FR-001
In `src/services/crew.ts` add the exported pure helper `deriveRunTitle(brief,
runId)` with `RUN_TITLE_MAX = 60`: first non-empty trimmed line; fall back to
`` `run ${runId.slice(-6)}` `` when the brief is empty/whitespace; truncate a
long line to exactly 60 chars with a trailing `…`. Set
`title: deriveRunTitle(run.brief, run.id)` on each item returned by `listRuns`.
**Depends on:** T1

## T3 — engine: title derivation unit test · FR-001
Add `tests/unit/crew-title.test.ts` covering first-line selection, leading-blank
skip + trim, long-line truncation (length 60, ends with `…`), exact-max-length
passthrough, and empty/whitespace → `run <last-6-of-id>` fallback.
**Depends on:** T2

## T4 — plugin: compact status dot in the list · FR-002
In `bb-plugin-postbox/app.tsx` add `StatusDot({ state })` — a small
color-coded dot (done=green, executing/planning/reviewing=blue, paused=amber,
failed=red, stopped=grey) with `role="img"` + `aria-label`/`title` set to the
state. Use it in `RunRow` beside the truncated `run.title` and the
`shipped/total` count, replacing the wide text chip in the list. Keep `StateChip`
for the detail header. **Depends on:** T1

## T5 — plugin: Working/Finished grouping · FR-003
In `bb-plugin-postbox/app.tsx` add `WORKING_STATES`
(`planning`/`executing`/`reviewing`/`paused`) and `groupRuns(runs)`: split into
Working/Finished, sort newest-first by `createdAt` within each, omit empty
groups. Render each group as a `Section` wrapping the `RunRow` list in `RunList`.
**Depends on:** T4

## T6 — plugin: chat-first run detail with icon controls · FR-004
Rewrite `RunDetailView` in `bb-plugin-postbox/app.tsx` as a flex column: a single
header row with an `IconControl` cluster (back, Pause, Resume, Cancel, details
toggle) each carrying an accessible `label`→`aria-label`/`title`; the 004
`Conversation` as the `flex-1` primary surface; the Tasks/Members/Summary panels
moved behind a collapsible `showDetails` drawer. Delete the old stacked text
buttons that sat above the conversation. **Depends on:** T5

## T7 — plugin: bottom composer = steer · FR-005
In `bb-plugin-postbox/app.tsx` add the `Composer` component pinned to the bottom
of the run detail (input + send icon). On submit, trim and, when non-empty, call
`rpc.call("steerRun", { runId, guidance })` — the existing
`POST /crew/runs/:id/guidance` path that appends an operator `guidance` activity
entry. Disable the composer with a hint when the run is terminal
(`TERMINAL.has(state)`) and while an action is busy. **Depends on:** T6

## T8 — plugin: remove the Inbox surface + RPCs · FR-006
In `bb-plugin-postbox/app.tsx` delete `InboxView` and the Inbox tab; reduce
`PostboxPage` to run-list (+ Settings icon) and run-detail surfaces. In
`bb-plugin-postbox/server.ts` drop `listActors` and `getInbox` from
`rpcContract`, remove their handlers, and delete the now-unused actor/inbox
types. Leave the engine `/actors` + `/actors/:id/inbox` endpoints in place.
**Depends on:** T1

## T9 — ANALYZE / VERIFY · FR-001..FR-006 + acceptance
Check spec↔plan↔tasks↔code consistency (every FR shipped, no scope creep beyond
adding `title` to the summary), confirm no Inbox tab or `listActors`/`getInbox`
RPC remains in the plugin, and run all checks green: `npm run build`, `npm test`,
`npm run lint`, and `cd bb-plugin-postbox && npx tsc --noEmit`. Verify live that
a steer note adds an operator guidance entry and 002/004 reads still work.
**Depends on:** T1, T2, T3, T4, T5, T6, T7, T8
