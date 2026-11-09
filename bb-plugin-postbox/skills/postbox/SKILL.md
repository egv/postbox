---
name: postbox
description: The Postbox sidebar panel — watch and steer crew runs and browse agent inboxes inside bb.
---

# Postbox panel

Adds a **Postbox** entry to the bb sidebar: a panel for the Postbox engine
(agent message bus & crew orchestrator). It is a read-first observer with
controls; it does not start runs or send messages (agents and the engine
CLI/MCP do that).

## What it shows

- **Crew runs** — a list of runs (state + shipped/total), and a detail view with
  the task graph (per-task status), crew members (role, activity, bb thread id),
  review summary, and **Pause / Resume / Cancel / Steer** controls.
- **Inboxes** — pick any actor in the tenant and read its messages.

Views refresh by polling every few seconds.

## Settings

- `engineBaseUrl` — **blank by default**, which runs the engine embedded in the
  plugin process (feature 013): no separate daemon. Set it to an external engine's
  base URL to use that instead (the remote / multi-user opt-in).
- `engineToken` — **secret**, server-only. Used only with an external multi-user
  engine (`AUTH_MODE=multi`). It is injected by the plugin server and is never sent
  to the browser/mobile client.

Change settings with `bb plugin config postbox`, then reload the plugin.

## Operating constraints

- The frontend calls only the plugin server RPC; by default the engine runs
  in-process (its loopback URL, and any external token, live on the server — never
  the client).
- All data is read live from the engine; the plugin stores nothing but settings
  and the engine's own SQLite store under its data dir.
- The panel shows only what the configured connection's tenant can see.
