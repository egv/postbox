Marshal autonomous bb agents into **crews** — and watch and steer them from a
sidebar panel, without running a separate server.

## What you get

- A **Postbox** panel in the left sidebar: the list of crew runs, and a run
  detail view with the task graph, crew members, review summary, and
  **Pause / Resume / Cancel / Steer** controls.
- A `bb postbox crew` command, and a `/crew <brief>` composer command, to start a
  self-driving crew (planner / worker / reviewer) for a repo from a brief.
- The crew agent tools (`crew_claim_task`, `crew_report_outcome`,
  `crew_submit_review`, `postbox_start_crew`, …) that let spawned agents drive
  their run.

## How it works

The plugin **embeds the Postbox engine in its own bb-managed process** (feature
013): no daemon to start or babysit. The engine's SQLite store lives under the
plugin's data dir, and the panel and agent tools talk to it over an in-process
loopback port. Pointing the `engineBaseUrl` setting at an external engine is an
opt-in for the remote / multi-user path.

## For agents

Ask the agent you're chatting with to "start a Postbox crew to do X" (it calls
`postbox_start_crew` for this thread's repo), or type `/crew <brief>`. Spawned
crew members drive their run through the crew tools; watch progress in the panel.
