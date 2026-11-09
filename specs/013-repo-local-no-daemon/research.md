# 013 — Research

## FR-001 spike: can the bb plugin host embed the engine in-process?

**Question.** Can the bb plugin server (bundled by `bb plugin build`) boot Fastify
and load the native `better-sqlite3` module in its own process, importing the
engine from `../src` — or does bundling/native-loading force the child-process
fallback?

**Method.** Temporarily imported `loadConfig`, `SqliteStore`, `buildServices`,
`buildApp` into `bb-plugin-postbox/server.ts` and added a reachable,
`POSTBOX_EMBED_SPIKE=1`-guarded block that builds the engine and
`app.listen({ port: 0, host: "127.0.0.1" })`. Ran `bb plugin build`, then loaded
the *built* `dist/server.js` in Node with a mock `bb` and the env flag set.

**Result — PASS.**
- `bb plugin build` succeeded. The engine (Fastify + services + store) is pulled
  into the bundle; `better-sqlite3` stays an externalized top-level import
  (`from "better-sqlite3"`) resolved at runtime via the bundle's
  `createRequire(import.meta.url)` shim from the plugin's own `node_modules`
  (where the prebuilt `better_sqlite3.node` lives).
- Running the built bundle logged `013 embed spike listening at
  http://127.0.0.1:55032` — i.e. Fastify bound a loopback port and the native
  SQLite module loaded and initialized **inside the bundled plugin context**.
- The only error (`e.onDispose is not a function`) came from the test's mock `bb`
  object missing a method the real host provides; it fired *after* the engine was
  already listening, so it does not bear on the spike.

**Decision.** Embed directly in the plugin process (FR-001 primary path). The
child-process fallback is **not** needed.

**Consequences for the implementation.**
- The plugin boots the engine on load and points its internal `base` URL at the
  in-process loopback server; the `engineBaseUrl` setting becomes an optional
  override (FR-004) rather than a required, operator-run daemon.
- The store must be a stable shared path (WAL) so the main window's plugin process
  and each spawned crew agent's plugin process reach the same DB (FR-002).
- The spike used `:memory:`; the real embed must not — an in-memory DB is
  per-process and would not be shared across the main window and spawned agents.
