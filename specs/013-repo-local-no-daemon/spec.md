# Feature 013 — Embed the engine (no daemon to babysit)

## Problem

Postbox today is a standalone HTTP **daemon** (`tsx src/index.ts`) you must start
and keep alive in a terminal; the bb plugin reaches it over loopback at a
configured URL (`default http://127.0.0.1:7000`). The process dies with the
terminal, and after that the panel and the crew agent tools can't reach it. You
should never have to run or babysit a separate process to use Postbox.

Our inspiration, **pi-messenger**, has no separate process at all — "No daemon,
no server, just files." We discussed going fully file-based, but that would also
rip out the 001 message bus's transport (topics, request/reply, long-poll,
tenancy/authz) and ~18 HTTP/contract test files. The chosen, least-destructive
path: **embed the existing engine inside the bb-managed plugin server process**.
bb starts and stops that process with the plugin, so there is nothing for the
operator to launch or babysit — while every service, route, and test is kept.

## Decision (this feature)

- **Embed, don't delete.** Keep `src/http`, `src/mcp`, `src/services`, and the
  whole test suite. Move the *hosting* of the engine from a standalone process
  into the plugin server process.
- **Single shared store, stable path, WAL.** One SQLite file shared by the main
  bb window's plugin process and every spawned crew agent's plugin process, via
  WAL (many processes, serialized writes). Not the cwd-relative `:memory:` default
  and not a per-repo file — see deferred.
- **Per-repo DB deferred.** A per-repo `<repo>/.postbox/postbox.db` (state travels
  with the repo) is attractive but needs multi-store routing through every route;
  it is out of scope here and noted as a follow-up. (Per-project *config* already
  lives in the repo via 010's `.postbox/crew.yaml`.)

## Functional requirements

- **FR-001 Engine embedded in the plugin process.** On plugin load, the plugin
  server builds the engine (`loadConfig` → `SqliteStore` → `buildServices` →
  `buildApp`) and listens on an **ephemeral loopback port** inside its own process,
  then points its internal `base` URL at that in-process server. No standalone
  `tsx src/index.ts` is required for normal use. The background sweepers
  (`reaper`, `retention`) run inside this process, `unref`'d.
  - **Spike (gating):** confirm the bb plugin host can boot **Fastify** and load
    **`better-sqlite3`** (native module) in-process, pulling the engine from
    `../src`. If it can, embed directly. **If native/bundling blocks it**, fall
    back to the plugin spawning the engine as a short-lived child it owns (bb still
    owns *that* lifecycle via the plugin) — still nothing the operator babysits.
    Record the outcome in `research.md`.
- **FR-002 Stable shared store.** The store path resolves to a fixed, writable
  location shared across processes (e.g. a bb plugin data dir, or
  `POSTBOX_DB`), opened in **WAL** with a `busy_timeout`. The main window and all
  spawned agents in a run reach the same DB, so a worker sees the run the panel
  started. (Each process hosts its own in-process engine; they coordinate only
  through the shared file — the pi-messenger shape, minus the separate daemon.)
- **FR-003 Liveness without a required external process.** The `reaper`/`retention`
  sweepers run inside the embedded engine. Because every participating process
  hosts an engine, sweeps happen as long as bb is running; correctness still does
  not depend on the timer (`sweep()` remains directly invocable, as the tests do).
  No separately-launched process is needed for liveness.
- **FR-004 External engine is an optional override, not the default.** The engine
  URL setting becomes an *override*: if explicitly set, the plugin uses that remote
  engine (the future multi-user / remote path); if unset (default), the plugin
  embeds. So the daemon can be *added back* deliberately later without code changes.
- **FR-005 Keep the seams (foundation only — nothing cross-agent built here).**
  `Store`, `Spawner`, `Waker`, `ThreadResolver` stay as interfaces with their bb
  implementations; `buildServices`/`buildApp` stay transport-agnostic. The embed
  reuses them unchanged. This feature adds **no** second-agent binding, no protocol
  document, and no per-runtime launcher.

## Non-goals

- Deleting the HTTP/MCP transports or the message bus (explicitly kept — "embed,
  don't delete").
- Per-repo `<repo>/.postbox/postbox.db` and multi-store routing (deferred).
- Any support for other coding agents, an MCP server *for them*, a published
  protocol, or per-runtime launchers.
- Committing crew work, Settings/panel UI changes, or crew lifecycle/roles/config
  semantics (010 stands).

## Touch points

- `bb-plugin-postbox/server.ts`: boot the embedded engine on load (build store +
  services + app, `listen` on an ephemeral loopback port), set `base` to it; make
  the engine-URL setting an optional override (FR-004). This is the bulk of the
  change.
- `bb-plugin-postbox/package.json`: ensure the engine's runtime deps (`fastify`,
  `better-sqlite3`, …) resolve for the plugin build; import the engine from `../src`.
- `src/config/config.ts`: a sane default store path for the embedded case; add a
  `busy_timeout` where the SQLite connection is opened (`src/store/sqlite/*`).
- `src/index.ts`: stays as a still-runnable standalone entry (the FR-004 override /
  dev convenience), but is no longer required for normal use.
- `src/http/*`, `src/mcp/*`, `src/services/*`: unchanged in behavior.

## Acceptance

- With **no `tsx src/index.ts` running**, opening the Postbox panel and starting a
  crew works: the plugin boots the embedded engine, the run executes, and crew
  agents drive it through their in-process engines against the shared DB.
- Killing/closing the terminal that once ran the daemon has no effect — there is no
  such process; bb owns the plugin lifecycle.
- Setting the engine-URL override points the plugin at an external engine instead
  (the override path still works).
- The existing 001–012 suites pass unchanged; the FR-001 spike outcome is recorded
  in `research.md`.
