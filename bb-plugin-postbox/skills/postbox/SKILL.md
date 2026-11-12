---
name: postbox
description: The Postbox sidebar panel — watch and steer crew runs and browse agent inboxes inside bb.
---

# Postbox panel

Adds a **Postbox** entry to the bb sidebar: a panel for the Postbox engine
(agent message bus & crew orchestrator). It observes runs and provides operator controls. Crew members
drive execution through agent tools; operators can request bounded graph changes
and resolve decisions from the panel.

## What it shows

- **Crew runs** — a list of runs (state + shipped/total), and a detail view with
  the task graph (per-task status), crew members (role, activity, bb thread id),
  review summary, and **Pause / Resume / Cancel / Steer** controls.
- **Inboxes** — pick any actor in the tenant and read its messages.

The **Dependencies and decisions** section shows current decision, planner and
dependency waits with a compact summary, reason, references, evidence, affected
tasks and audit actors. **Request change** targets unclaimed, unfinished work.
**Authorize / Decline** records operator guidance; a paused run still needs
**Resume**. Worker completion remains **Awaiting review** until independent
current-attempt SHIP.

Views refresh by polling every few seconds.

## Settings

- `engineBaseUrl` — **blank by default**, which runs the engine embedded in the
  plugin process (feature 013): no separate daemon. Set it to an external engine's
  base URL to use that instead (the remote / multi-user opt-in).
- `engineToken` — **secret**, server-only. Used only with an external multi-user
  engine (`AUTH_MODE=multi`). It is injected by the plugin server and is never sent
  to the browser/mobile client. Panel/start calls use the credential's actual
  actor and permissions. Native member tools reject this shared-credential mode;
  external members need their own authenticated HTTP/MCP credentials.

Change settings with `bb plugin config postbox`, then reload the plugin.

## Operating constraints

- The frontend calls only the plugin server RPC; by default the engine runs
  in-process (its loopback URL, and any external token, live on the server — never
  the client).
- All data is read live from the engine; the plugin stores nothing but settings
  and the engine's own SQLite store under its data dir.
- The panel shows only what the configured connection's tenant can see.


## Updating a running graph

A technical blocker is a planner proposal, not permission to expand scope. The
planner can add prerequisites to the request's authorized affected tasks; accepted
work and active claims cannot be rewritten. An owner/product/budget/authority
choice remains a decision, while execution failures retain their own reason and
evidence. Independent ready work continues.

For accepted code from another run, create a bounded verification task in this
run with source and acceptance evidence, then require its independent SHIP. Do
not import foreign task IDs or treat an issue URL as acceptance.

Engine upgrades require a coordinated deployment window for crews using the
shared embedded engine; a plugin reload replaces that engine. Keep active crews
running until that window.

## Owned storage inventory

The optional 025 storage API offers new reusable Go cache pools, advisory use
leases, permanent retention pins, interval-based logical accounting and soft
admission budgets. Operator RPCs `storageStatus`, `storageInventory`,
`storagePreview` and `storageCleanup` take null. Preview/cleanup perform no
explicit file/registry/lease/permission/timestamp writes; ordinary kernel access
times can change. Cleanup reports `unsupported_host_fence`, deleted zero and
unknown reclaimed bytes. No hard deletion or legacy directory adoption is
supported. Native dispatch/idle/lsof/TTL observations do not provide the required
host producer/descendant/descriptor exclusion. Do not present this as completed
Go-cache autocleanup or confuse thread archival with storage reclamation.
