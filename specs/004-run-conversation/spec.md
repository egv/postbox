# Feature 004 — Run Conversation (human-readable crew timeline)

## Problem

The Postbox panel showed a crew run's **current state** (task graph + member
list) but no narrative: you could see "there is a run with some agents" but not
*what happened* or *what is happening*. You could not tell who did what, in what
order, and you could not open an agent's actual bb thread to look closer. As the
user put it: "technically it all works, but it's completely unusable."

The reference experience is pi-messages: a group chat where the orchestrator
says "you go do this", an agent replies "ok, done", and so on — so a human can
read the run top-to-bottom and understand it.

## What we built

1. **An append-only activity timeline in the engine.** A new `crew_activity`
   table + `CrewActivityEvent` type. `CrewService` records one human-readable
   entry at each meaningful transition: run started, member joined, plan
   submitted (with the task list), task claimed, task completed/failed, review
   (SHIP / NEEDS_WORK / MAJOR_RETHINK, with feedback), operator guidance,
   pause/resume/cancel, member died, run complete. Served chronologically by
   `GET /crew/runs/:id/activity`. Activity ids are monotonic ULIDs so entries
   recorded in the same millisecond still sort in insertion order.

2. **A Conversation view in the panel.** The run detail leads with the timeline
   rendered as a chat: role-colored bubbles (Planner / Worker / Reviewer /
   You / System), who + time, the sentence, and an expandable detail (plan
   list, review feedback, guidance, brief). Operator entries are right-aligned
   like your own messages; run-level events render as centered system notes.

3. **Click an agent → open its bb thread.** Member rows and chat authors are
   clickable and open that member's bb thread in a split via
   `useBbNavigate().toThread(threadId, { split: true })`.

## Decisions

- **Engine records the timeline, not the agents.** The entries are a
  deterministic side effect of the protocol operations the engine already
  handles, so the narrative is always accurate and costs no agent tokens — we do
  not rely on agents posting chat messages.
- **Append-only, current-state untouched.** The timeline is additive; it does
  not change task/member/run state or the existing 002 panel reads.

## Acceptance

- Driving a run through the engine produces an ordered, readable feed ending in
  a "run complete" note (verified live with the fake spawner, and by
  `tests/integration/crew.activity.test.ts`).
- The panel shows the run as a chat and opens an agent's bb thread on click.

## Notes / follow-ups

- The timeline begins when this feature shipped; runs that finished earlier have
  no backfilled history (the table is new).
- Live polling reuses the panel's existing ≤3s poll. A future enhancement could
  switch to realtime push when the SDK surface is wired for it.
