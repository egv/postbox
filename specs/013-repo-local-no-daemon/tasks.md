# 013 — Tasks

All done (built by hand; verified by spike + e2e + live install).

- [x] **T1** FR-001 spike — confirm the bb plugin host bundles + loads Fastify and
  native `better-sqlite3` and can listen in-process. (research.md: PASS.)
- [x] **T2** `src/embed.ts` — `startEmbeddedEngine(dbPath) → { baseUrl, dispose }`:
  config → `SqliteStore` → `buildServices` (BbCli spawner/waker) → `buildApp`,
  listen on ephemeral loopback, start `reaper`/`retention`, return teardown.
- [x] **T3** `SqliteStore` — set `journal_mode = WAL` and `busy_timeout = 5000`
  (FR-002).
- [x] **T4** Vendor bundle — `npm run build:plugin-engine` (esbuild, `better-
  sqlite3` external) → `bb-plugin-postbox/vendor/engine.mjs`; tracked
  `vendor/engine.d.mts`; `vendor/*.mjs` gitignored.
- [x] **T5** `bb-plugin-postbox/server.ts` — resolve the store path (POSTBOX_DB →
  plugin data dir → home), `bootEmbeddedEngine` wires `startEmbeddedEngine` +
  `bb.onDispose`; default to embed, honor a non-blank `engineBaseUrl` as an
  external override (FR-004); settings labels updated.
- [x] **T6** Verify — engine suite 177/177 + lint clean; plugin `tsc` + `bb plugin
  build` clean; e2e: RPC → in-process engine → sqlite returns runs/models/roles;
  `onDispose` tears down.
- [x] **T7** Live — `bb plugin install .` (vendored import accepted), plugin log
  shows `engine embedded (db <dataDir>/plugins/postbox/postbox.db) listening at
  127.0.0.1:<port>`; embedded engine serves 200; old standalone daemon retired.
- [x] **T8** Docs — root README (run model), plugin README + PLUGIN_OVERVIEW
  (embed, not proxy; the template boilerplate replaced), skill settings.

## Deferred (noted in spec Non-goals)

- [ ] Per-repo `<repo>/.postbox/postbox.db` + multi-store routing.
- [ ] Re-add an HTTP/MCP remote transport as an adapter (only if/when multi-user
  is wanted).
