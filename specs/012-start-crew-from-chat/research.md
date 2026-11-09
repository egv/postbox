# Research 012 — Start a crew from bb chat

Spec: [spec.md](./spec.md) · Plan: [plan.md](./plan.md) · Tasks: [tasks.md](./tasks.md)

## Verified facts

- **`bb thread show <threadId> --json` returns `environment.path`** — the thread's
  working repo (confirmed `/Users/egv/dev/bbplugin`). This is what FR-001's
  `BbCliThreadResolver` parses. No repo needs to be typed by the caller.
- **The engine already shells `bb`.** `src/services/spawner.ts` (`BbCliSpawner`)
  runs `bb thread spawn` via `node:child_process spawn` with an argv array,
  validates caller-influenced tokens with `safeToken`/`safeRef`, confines repo
  paths with `canonicalizeRepoPath(path, repoRoots, requireAllowlist)`, and parses
  JSON output tolerantly (`parseThreadId`). The `ThreadResolver` mirrors every one
  of these patterns and reuses the same exports and env knobs (`BB_CLI`,
  `POSTBOX_REPO_ROOTS`, `AUTH_MODE`), so no new config is introduced.

## FR-004 composer-command SPIKE — RESOLVED (T5)

> **Status:** DONE. Outcome: **FALLBACK path** (rewrite the draft into a
> ready-to-send prompt). Direct RPC start from the composer command handler is
> not supported by the current Plugin SDK.

**Question (gating):** Can the `run` handler registered via
`app.composer.experimental_registerCommand` obtain the current thread id and call
the plugin's `startCrewFromThread` RPC directly?

**What the SDK exposes** (from `@get-bb/plugin-sdk` bundled types,
`ExperimentalComposerCommandRegistration` + `PluginComposerApi` +
`PluginComposerScope`):

- The registration is `{ id, title, run, defaultShortcut? }`. **There is no
  `trigger` field** — a registered command surfaces through the composer's `/`
  command menu and keyboard settings by `id`; the spec's "trigger `/`" is that
  menu, not a registration property. (Adding a `trigger` key fails `tsc`.)
- The `run` handler receives **only** `context: { composer: PluginComposerApi }`.
- **Thread id IS available:** `composer.scope` is a `PluginComposerScope`; for a
  `thread` (and `queued-message`) scope it carries `threadId: string` (a
  `new-thread` scope has `projectId` instead, no thread/repo yet).
- **The draft IS available/editable:** `composer.text` (current plain text) and
  `composer.replace({ text, mentions })` / `composer.submit()`.
- **But there is NO imperative RPC client in the handler.** The app's RPC client
  is obtained via `useRpc()`, a **React hook** — callable only during a component
  render, not inside a plain `run()` callback. The handler ctx provides no rpc
  client, and `PluginAppBuilder` exposes no non-hook rpc accessor. The frontend
  also cannot reach the engine directly (the engine URL/token live server-side in
  `server.ts`). So the command **cannot** call `startCrewFromThread` directly.

**Decision:** **FALLBACK.** The `/crew` command reads the draft
(`composer.text`) and rewrites it via `composer.replace(...)` into a ready-to-send
prompt:

> `Start a Postbox crew for this repo using the postbox_start_crew tool with this
> brief: <brief>`

The user presses Enter; the chatting agent runs the `postbox_start_crew` tool
(FR-003), which has `ctx.threadId` and calls `POST /crew/runs/from-thread`
(FR-002). Same outcome — a crew for this thread's repo — one hop later, entirely
within supported SDK APIs.

**Implemented in** `bb-plugin-postbox/app.tsx` (inside `definePluginApp`, next to
the nav-panel slot).

> Note: the live `/crew` behavior is an OPERATOR live-check (like the 002/003 UI
> checks) — not a CI gate. If a future SDK adds an imperative RPC client (or the
> run ctx gains one), the handler can be upgraded to the direct-start path:
> read `composer.scope.threadId`, call `startCrewFromThread`, then
> `composer.replace({ text: '', mentions: [] })` to clear the draft and surface
> the run link.
