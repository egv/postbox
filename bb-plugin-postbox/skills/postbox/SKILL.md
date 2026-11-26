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

## Advisor and Council consultations

Operators and planners can use `postbox_consultation_prepare` before a crew or
during root-cause/review work. Supply `key`, engine-host `repoPath`, mode
`advisor|council`, exact question/scope, options/ruleOuts arrays, and source refs
`[{path,identity,line?}]`; optional skills are explicit reference paths. The
engine does not read those files or attest their contents. Save the returned ID.
Use `postbox_consultation_get` with `{id}` or cancel with
`{id,key,expectedVersion,reason}`. Replaying prepare returns its CURRENT state,
including cancellation. These calls grant no task/review/retry/publication rights.

Ordinary execution uses fresh normal BB agents. Analysis-only prompts are instructions;
filesystem/tools/peer isolation is **not enforced**. Configure the plugin's
`consultationHostId` with the SDK host ID whose filesystem hosts the embedded
engine. Native start binds the calling thread's project/environment; HTTP/MCP/CLI
start requires `{id,projectId,environmentId}`. The target must match the configured
engine host and preparation's canonical repo. External engines without an adapter,
blank host binding, and no-spawn mode return501 before dispatch. Native external start refuses locally;
use authenticated HTTP with explicit destination for an external executor. Same path strings
on another host do not match. A central server cannot prepare a remote caller's
filesystem through this same-host adapter.

Use `postbox_consultation_start` with `{id,key?,maxPasses?}` (native context is
injected), then `progress` with `{id}` for one finite observation. Named profiles
win; otherwise actual BB project defaults are used. Unknown upstream vendor/model
identity stays explicit. Known unavailable named seats are reported, with no silent
default substitution. Pass1 is blind; `challenge` sends only <=5 curated disputed
claims to the same advisors, default2/hard3 passes. `finish` records coordinator
synthesis, never SHIP/acceptance/task/retry authority. Keyed commands also require
`key,expectedRevision`; challenge adds `claims,reason,sources`, finish adds
`synthesis`, stop adds `reason`. See specs/031-advisor-council/ordinary-agents.md
for exact contracts. Use stop before cancelling a running preparation.

Timeout does not prove that a dispatch failed. Unknown delivery retains its
reservation across restart and is never automatically resent. Replaying the same
key retrieves current state. `reconcile` records a proposed thread ID for audit;
it grants no read/control. Only an authentic spawn result grants controller
ownership. Threads remain visible, outside crew member/organizer cleanup. Disposal
detaches them; it does not mean stopped. Settlement is SDK-observed, not OS process
exclusion. Owner decisions remain with the coordinator/human; no030 integration.
Native tools reject shared external bearer identity; consultation MCP is local-mode
only, with authenticated HTTP available in multi mode. No live-provider acceptance
is claimed by fakeSDK tests.


Panel cap/role saves use POST /v1/crew/projects/config/preserve to retain the
latest consultation subtree, including edits made after the panel opened.
An older external engine must refuse that route; there is no replacement-PUT
fallback. The matching local MCP operation is postbox_config_preserve; multi-mode
stdio refuses unverified ownership. Explicit full config replacement remains
available through the existing HTTP PUT. Invalid raw fields and oversized final
YAML fail before truncation. String limits follow JSON Schema Unicode code points,
with separate UTF8 request/file limits.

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
