# Feature 005 — Crew Console UX (readable list, chat-first run view)

## Problem

The Postbox panel works but is hard to use on a phone:

1. **The run list is unreadable.** Runs are shown by raw ULID — you can't tell
   one from another. The big text status chip ("executing"/"done") eats scarce
   mobile width.
2. **The run detail doesn't feel like a chat.** The pause/cancel/steer controls
   sit *on top of* the conversation and look clumsy, and the steer input is a
   small box above the chat rather than a message composer at the bottom. You
   should be able to just type into the chat and have the coordinator act on it.
3. **The Inbox tab is obsolete.** Now that runs have a conversation view, the
   raw per-actor inbox browser is noise.

## Goals

- Tell runs apart at a glance and see their status without wasting space.
- A run reads and behaves like a messenger thread: conversation fills the view,
  controls are compact icons, and a composer at the bottom steers the crew.
- Remove the Inbox tab.

## Functional requirements

- **FR-001 Human-readable run name.** Each run shows a readable title derived
  from its brief (first line / sentence, trimmed to ~60 chars; fall back to a
  short id suffix when the brief is empty). The engine run summary
  (`GET /crew/runs`) carries this `title` so the list need not fetch each run.
- **FR-002 Compact status.** Replace the big text chip in the run *list* with a
  small color-coded status dot (done = green, executing/planning/reviewing =
  blue, paused = amber, failed = red, stopped = grey) plus the shipped/total
  count. The full textual state can remain inside the run detail header.
- **FR-003 Status grouping.** Group the run list into **Working** (planning /
  executing / reviewing / paused) and **Finished** (done / stopped / failed),
  Working first, newest-first within each group. Empty groups are omitted.
- **FR-004 Chat-first run detail.** The conversation is the primary surface and
  fills the available height. Pause / Resume / Cancel become compact **icon
  buttons** in a single header row (with accessible labels/tooltips), not large
  text buttons stacked above the chat.
- **FR-005 Bottom composer = steer.** A message composer is pinned to the bottom
  of the conversation (like a chat app). Sending a message calls the existing
  steer/guidance endpoint; the note appears in the timeline as an operator
  "guidance" entry and the coordinator accounts for it. The composer is disabled
  (with a hint) when the run is terminal.
- **FR-006 Remove Inbox.** Remove the Inbox tab and its plugin RPCs
  (`listActors`, `getInbox`) from the panel. The run list / run detail become the
  only surfaces. (Engine `/actors` + `/actors/:id/inbox` endpoints may stay; the
  panel simply stops using them.)

## Non-goals

- Realtime push (keep the existing ≤3s polling).
- Message threading or per-message reactions.
- Changing the engine's activity model (004) beyond adding `title` to the summary.

## Touch points

- Engine: `src/services/crew.ts` `listRuns` → add `title`; `src/contracts/crew.ts`
  `CrewRunSummary` type; a small unit test for title derivation.
- Plugin: `bb-plugin-postbox/app.tsx` (RunList grouping + dots, RunDetail chat
  layout + bottom composer, drop InboxView + tab), `bb-plugin-postbox/server.ts`
  (drop `listActors`/`getInbox` from the contract + handlers + unused types).

## Acceptance

- The list shows readable titles, a status dot, and Working/Finished groups.
- The run view is chat-first with icon controls and a bottom composer that steers
  the crew (verified live: typing a note adds an operator guidance entry).
- No Inbox tab remains; the plugin builds clean and features 002/004 reads still
  work.
