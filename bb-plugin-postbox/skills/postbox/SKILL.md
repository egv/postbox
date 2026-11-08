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

- `engineBaseUrl` — the Postbox engine base URL (default `http://127.0.0.1:7000`).
- `engineToken` — **secret**, server-only. Required only when the engine runs in
  multi-user mode (`AUTH_MODE=multi`). It is injected by the plugin server and is
  never sent to the browser/mobile client.

Change settings with `bb plugin config postbox`, then reload the plugin.

## Operating constraints

- The frontend calls only the plugin server RPC; the engine URL and token live
  on the server.
- All data is read live from the engine; the plugin stores nothing but settings.
- The panel shows only what the configured connection's tenant can see.
