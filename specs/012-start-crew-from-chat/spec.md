# Feature 012 — Start a crew from bb chat (`/crew` + agent tool)

## Problem

The only way to start a crew today is the `bb postbox crew` CLI (terminal) —
inconvenient, especially on mobile. You should be able to start a crew from
within a bb thread: either by typing `/crew <brief>` in the composer, or by
asking the agent you're chatting with.

## Key fact (verified)

`bb thread show <threadId> --json` returns `environment.path` — the thread's
working repo (confirmed: `/Users/egv/dev/bbplugin`). The engine already shells
`bb` (the spawner), so it can resolve "which repo is this thread" from a
`threadId` alone. No repo needs to be typed.

## Functional requirements

- **FR-001 Resolve a thread's repo (engine).** A `ThreadResolver` (interface,
  mirroring `Spawner`) with a `BbCliThreadResolver` that runs
  `bb thread show <threadId> --json` and returns `environment.path`. The
  `threadId` is validated as a safe token (no flag/argv injection, like
  `safeToken`); the resolved path goes through `canonicalizeRepoPath` (allowlist
  in multi mode). A `FakeThreadResolver` for tests.
- **FR-002 Start-from-thread endpoint.** `POST /crew/runs/from-thread`
  `{ threadId, brief, workers?, isolation? }`: resolve the repo via FR-001, then
  start the crew exactly as `POST /crew/runs` would (same `CrewService.start`),
  returning `{ id, state, createdAt }`. Clear errors if the thread is unknown or
  its repo can't be resolved.
- **FR-003 Agent tool `postbox_start_crew`.** Registered via
  `bb.agents.registerTool` (plugin): params `{ brief, workers?, isolation? }`;
  the handler passes `ctx.threadId` + the brief to FR-002 (through the plugin
  server, which holds the engine URL/token) and returns a short confirmation with
  the run id + a `@thread`/panel deep link. So the chatting agent can start a
  crew for *this* repo when asked in plain language.
- **FR-004 `/crew` composer command.** `app.composer.experimental_registerCommand`
  with id `crew`, trigger `/`: the `run` handler takes the composer draft text as
  the brief and starts a crew for the current thread's repo via FR-002, then
  clears the draft and surfaces the run link.
  - **Spike (gating):** confirm the composer-command handler can obtain the
    current thread id and call the plugin RPC. If it can, implement the direct
    start. **If it can't**, fall back: the command replaces the draft with a
    ready-to-send prompt (e.g. "Start a Postbox crew for this repo: `<brief>`")
    that the agent runs via FR-003. Record the outcome in `research.md`.
- **FR-005 Discoverable + safe.** Both entry points surface the run in the
  Postbox panel and return a deep link. The `bb postbox crew` CLI stays. No
  engine write touches anything outside the resolved repo; a bad/empty brief
  starts nothing.

## Non-goals

- Streaming crew progress into the chat thread (watch it in the panel; a future
  idea).
- Starting a crew in a *different* repo than the thread's (v1 targets the
  thread's own repo; `--repo` stays on the CLI for cross-repo).
- Changing the crew lifecycle, roles, or config resolution (010 file config
  still applies to the resolved repo).

## Touch points

- Engine: new `src/services/thread-resolver.ts` (`ThreadResolver` +
  `BbCliThreadResolver` + `FakeThreadResolver`), wired in `container.ts`;
  `src/services/crew.ts` or a thin method for start-from-thread;
  `src/http/routes/crew.ts` (`POST /crew/runs/from-thread`) +
  `src/contracts/crew.ts` schema; `src/config/config.ts` if a bb-bin knob is
  needed (reuse the spawner's).
- Plugin: `bb-plugin-postbox/server.ts` (a `startCrewFromThread` RPC + the
  `postbox_start_crew` agent tool), `bb-plugin-postbox/app.tsx` or the app entry
  (`experimental_registerCommand` for `/crew`).
- Tests: ThreadResolver token validation + path confinement (FakeThreadResolver);
  `from-thread` route resolves + starts (and rejects unknown thread / empty
  brief); agent-tool request shaping. The composer `/crew` live behavior is an
  operator live-check (like 002/003 UI checks).

## Acceptance

- In a bb thread, typing `/crew implement X` (or asking the agent to start a
  crew) launches a crew against **that thread's repo** and returns a run link —
  no `--repo`, no terminal.
- The engine resolves the repo from the thread id via `bb thread show`;
  threadId/path are validated and confined; a bad brief starts nothing.
- Engine suite green (001–011 unaffected); the composer-command spike outcome is
  recorded.
