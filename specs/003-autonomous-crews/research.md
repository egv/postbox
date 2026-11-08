# Phase 0 Research: Autonomous Crews

The clarify session fixed scope (per-thread tool access, working-tree-only
output, checks-pass = done). The open item is the **mechanism** for giving a
spawned agent the crew tools bound to its own identity. This resolves it and the
other design points.

## D1 — How a spawned agent gets the crew tools (the spike)

- **Decision**: Expose the crew protocol as **bb agent tools contributed by the
  `bb-plugin-postbox` plugin** (Plugin SDK agent-tool surface). A spawned crew
  thread, like any bb agent, sees these tools and calls them to drive its run.
- **Why**: `bb thread spawn` has **no per-thread MCP flag**; bb agents get tools
  via their provider + plugin/agent configuration. Plugin agent tools are
  provider-agnostic (work for any bb agent), need no per-working-context config
  files, and run in the bb host where the calling thread's context is available —
  which is exactly what we need to resolve identity (D2). This refines FR-001's
  "attach the MCP server" wording to "grant the tools via the plugin's agent-tool
  surface" — same capability, cleaner mechanism.
- **SPIKE RESULT (confirmed 2026-11-08) ✅**: The Plugin SDK exposes
  `bb.agents.registerTool({ name, description, instructions?, parameters,
  execute(params, ctx) })`. The per-call context **`PluginAgentToolContext`
  carries `threadId` and `projectId`** (plus an abort `signal`). So a crew agent
  tool's `execute(params, ctx)` gets the **calling thread id** directly — exactly
  what identity resolution (D2) needs. Tools are offered to agent threads
  generally; a non-member thread calling a crew tool is rejected because its
  `threadId` maps to no crew member (D2). `instructions` can append per-tool usage
  guidance to the session. **No MCP config files needed — the plugin agent-tool
  approach is confirmed feasible; the fallback is not required.**
- **Alternatives**:
  - *Working-context MCP config file* (write a provider MCP config, e.g.
    `.mcp.json`, into the run's checkout so the agent loads the Postbox stdio MCP
    server). Rejected as primary: in **shared** isolation all members share one
    checkout → one config → can't bind per-member identity; also provider-specific.
    Kept as **fallback** if the spike fails (with per-member worktrees to isolate
    the config + a per-config actor env).
  - *CLI-only* (`bb postbox crew-*` shell commands) — rejected by clarify (clunky
    prompts, slower loop), but usable as a last resort.

## D2 — Binding a tool call to the right crew member (identity)

- **Decision**: Each crew agent tool resolves the **calling thread id → crew
  member** (the engine already stores each member's `bb_thread_id` at spawn), then
  calls the engine endpoint **as that member's actor**. If a lookup by thread id
  is needed, add an additive engine read `getMemberByThreadId` (internal).
- **Why**: Members are spawned as threads with a recorded `bb_thread_id`; the
  plugin tool runs host-side with the calling thread id, so the mapping is exact
  and needs no secret in the agent. Preserves the engine's existing role
  authorization (planner/worker/reviewer) and tenancy.
- **Alternative**: pass the member actor id into the agent's prompt and have it
  echo it back on each call — rejected (spoofable, fragile).

## D3 — Role briefs (the autonomy instructions)

- **Decision**: Extend the existing spawn prompt (the `BbCliSpawner` already sends
  one via `--prompt-file`) with a **role-specific brief**:
  - *planner* → explore the repo + brief, then call the submit-plan tool with a
    task DAG; stop.
  - *worker* → loop: claim a ready task → do the work in the checkout → **run the
    project's checks** → report `completed` (if they pass) or `failed`; heartbeat;
    stop when no claimable work.
  - *reviewer* → for each completed task, inspect the work and submit SHIP /
    NEEDS_WORK / MAJOR_RETHINK with feedback; loop until the run ends.
  Each brief includes the run id, the working-context path, and the
  reserve-before-edit + stay-in-context rules.
- **Why**: The prompt is how a bb agent is told what to do; the briefs turn the
  generic agent into a role. Kept as editable text (`role-briefs.ts`).

## D4 — "Done = checks pass" (clarify Q3)

- **Decision**: Enforced in the **worker role brief** — the agent runs the
  project's available checks and only reports `completed` on pass; the engine
  records the reported outcome unchanged. No engine logic change (the agent is the
  actor). If a repo has no runnable checks, making the change suffices.
- **Why**: Keeps the engine generic (it records outcomes) and puts the
  build/test knowledge where it belongs — the coding agent. The reviewer remains
  a second gate.

## D5 — The one-liner starter

- **Decision**: A plugin **CLI command** `bb postbox crew "<brief>" --repo <path>
  [--workers N] [--isolation shared|worktree] [--model-*]` that POSTs to the
  engine's existing `POST /crew/runs` (real `BbCliSpawner`, so agents actually
  spawn) and prints the run id + a panel deep link.
- **Why**: The plugin already owns a `bb postbox` CLI namespace (feature 002
  scaffold); reusing it is the shortest path to "brief + repo → running crew."
  A `/crew` composer action can be added later; the CLI is the v1 surface.
- **Alternative**: composer pill / slash command — deferred (CLI is enough for v1).

## D6 — Confinement & safety

- **Decision**: Reuse 001's working-context + file reservations + liveness
  recovery + review cap + pause/cancel. The role briefs instruct agents to
  reserve a path before editing and to stay within the working context; the
  engine's reservation conflict + reaper already enforce the hard parts.
- **Why**: The safety machinery exists and is tested (001); this feature wires
  agents to use it rather than inventing a new sandbox.

## D7 — Testing

- **Decision**: Unit/integration for the agent-tool handlers (thread→member
  resolution, each protocol call, error/auth“wrong role” paths) and the starter,
  against the engine test harness with a faked bb tool-context. **One real
  end-to-end** autonomous run against a tiny sample repo, validated live in bb
  (like 002's live-checks), is the acceptance proof for SC-001/003.
- **Why**: Honors Principle III for the deterministic logic; the genuinely
  agent-driven behavior can only be proven with real agents, live.

## Resolved

All design points fixed. The one residual *mechanism* risk (D1 spike) is the
first implementation step; the fallback (working-context MCP config + worktrees)
keeps the feature feasible within the same principles if the agent-tool surface
can't see the calling thread id.

## D8 — Live-run learnings (first autonomous e2e, 2026-11-08)

The first real planner→worker→reviewer run (T009, run
`01M6XRDMATZ2EJNPZTFFRDQ4JG` against `/tmp/crew-demo`) reached `done`, but
surfaced two issues worth recording so they don't recur:

- **Bodyless POSTs must not advertise a JSON body.** The crew agent tools (and
  the panel RPC proxy) set `content-type: application/json` on *every* request,
  including bodyless POSTs like `crew_claim_task` / pause / resume / cancel.
  Fastify rejects an empty body under that content-type
  (`FST_ERR_CTP_EMPTY_JSON_BODY`, HTTP **400**), and the engine's error handler
  had no branch for a Fastify client error, so it **masked the 400 as a
  `500 INTERNAL`** — which read like a backend crash and only hit POST tools
  (GET-based `crew_status` was fine). Fix: the HTTP clients only send the JSON
  content-type when there is a body, and `app.ts` now surfaces any Fastify 4xx
  as a client error (`INVALID_BODY`) instead of a fake `INTERNAL`. Regression:
  `tests/integration/empty-json-body.test.ts`.

- **bb agents are turn-based, so the crew needs a message-wake.** An idle member
  only acts on its next scheduled turn, so after a task becomes
  claimable/reviewable the pipeline can stall for the member's whole poll
  backoff (minutes). In the live run this was worked around with "take your turn
  now" steer nudges — the agents still made every protocol call themselves, but
  a snappy self-driving run needs the engine to **wake the relevant idle member
  the instant its work is available** (task ready → wake a worker; task
  completed → wake the reviewer; review SHIP unblocks a task → wake a worker).
  **Implemented (T018):** `src/services/waker.ts` defines a `Waker` interface
  (mirroring `Spawner`) with `BbCliWaker` shelling `bb thread tell <id> --mode
  auto` — which starts a turn on an idle thread or harmlessly steers a live one,
  so the engine needn't track idleness — plus a `NoopWaker` default so tests and
  non-bb deployments never shell out. `CrewService.wakeRole` fires it
  fire-and-forget and autonomous-only at the three transitions (completed →
  reviewer; task-now-ready → workers; resume → both). **Why the engine, not the
  plugin:** the engine is already bb-coupled via `BbCliSpawner`, and the backend
  plugin SDK exposes no thread-send, so a plugin bridge would also have to shell
  out to `bb` behind an extra poll loop — more moving parts for no benefit.
