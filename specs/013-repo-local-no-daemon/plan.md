# 013 — Plan

Built by hand (not via the crew): the crew runs *on* the engine, so having it
rebuild the engine's hosting substrate is circular (same reasoning as 011).

## Approach

Embed the existing engine in the bb-managed plugin process; keep every service,
route, and test. The plugin server, which is a single long-lived bb-managed
process that all crew agent tool calls already funnel through, becomes the
engine's host — so there is no separate daemon and no multi-process store to
coordinate.

## Decisions (grounded in spikes against the real SDK/host)

1. **Embed via loopback HTTP, zero churn to callers.** `src/embed.ts`
   (`startEmbeddedEngine(dbPath) → { baseUrl, dispose }`) builds config → store →
   services → `buildApp`, listens on an ephemeral `127.0.0.1` port, starts the
   `reaper`/`retention` sweepers, and returns teardown. The plugin points its
   existing `base` URL at it, so every RPC method and crew tool is unchanged.
   (Spike: the built plugin bundle boots Fastify + native `better-sqlite3` and
   listens — see research.md.)
2. **Vendored bundle, not `../src`.** `bb plugin install` rejects server imports
   that escape the plugin dir. So `src/embed.ts` is bundled (esbuild, `better-
   sqlite3` external) to `bb-plugin-postbox/vendor/engine.mjs` and imported
   locally; `npm run build:plugin-engine` regenerates it; a tracked
   `vendor/engine.d.mts` carries the types.
3. **Store path = plugin data dir.** `POSTBOX_DB` if set, else a `postbox.db`
   sibling of `bb.storage.database().name` (`<dataDir>/plugins/postbox/`) — a
   sanctioned, writable, persistent, plugin-scoped location. WAL + `busy_timeout`
   added to `SqliteStore`.
4. **External engine is an opt-in override.** `engineBaseUrl` defaults to blank
   (embed); a non-blank value uses an external engine (remote / multi-user).
5. **Teardown.** `bb.onDispose(engine.dispose)` stops sweepers and closes the
   server + store on reload/disable/shutdown.

## Out of scope (deferred)

Per-repo `<repo>/.postbox/postbox.db` + multi-store routing; deleting the
HTTP/MCP transports; any cross-agent work.
