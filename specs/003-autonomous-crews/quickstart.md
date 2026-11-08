# Quickstart & Validation: Autonomous Crews

Proves a crew runs itself. Contracts:
[crew-agent-tools.md](./contracts/crew-agent-tools.md); design in
[research.md](./research.md) / [data-model.md](./data-model.md).

## Prerequisites

- Postbox engine (001) running, reachable by the plugin (as in 002).
- `bb-plugin-postbox` installed (002), now with the crew agent tools (this feature).
- A small throwaway git repo with a trivial, well-scoped task and runnable checks
  (e.g. a `test` script).

## Step 0 — Spike (do first)

Confirm the plugin can register bb **agent tools** and that a tool handler sees
the **calling thread id** (research D1). If yes → proceed. If no → switch to the
documented fallback (working-context MCP config + per-worker worktrees).

## Scenario 1 — A crew runs itself (US1/US2, SC-001/002/003)

```bash
bb postbox crew "Add a /health route that returns ok, with a test" \
  --repo /path/to/sample --workers 2
# → prints runId + a panel link
```

Open the run in the Postbox panel and watch, making **no** manual protocol calls:

1. A **planner** thread spawns, explores the repo, and submits a task graph → run
   goes **executing** (SC-003: the plan came from an agent).
2. **Worker** threads claim ready tasks in dependency order (≤ `--workers`),
   reserve files, make changes, **run the checks**, and report completed/failed.
3. The **reviewer** thread SHIPs good work (or sends it back) until tasks are
   terminal.
4. The run reaches **done**; the change is present in `/path/to/sample`
   (working-tree only — no commit/PR). **Zero** human protocol calls (SC-001).

## Scenario 2 — Robust to agent failure (US3, SC-004/005)

Kill a worker thread mid-task (e.g. `bb thread stop <id>`); confirm its task is
re-queued and another worker finishes it, and the run still completes. Force a
non-converging review and confirm it stops at the iteration cap as needs-human
(no infinite loop).

## Scenario 3 — Operator stays in control (US4, SC-006/007)

From the panel (002): **Pause** → workers stop claiming new tasks; **Resume** →
they continue; **Steer** a note → agents take it into account; **Cancel** → agents
stop, 0 dangling claims/reservations. Confirm agents changed **only** files inside
the working context and never co-edited a reserved file.

## Regression (SC-008)

```bash
npm test            # engine (001) suite stays green
# bb plugin build   # plugin (002) still builds; existing panel behavior unchanged
```

## Deterministic tests (CI-able, no live agents)

The agent-tool handlers (thread→member resolution, each protocol call, wrong-role
rejection) and the starter (validation, POST, link) are covered by
unit/integration tests against the engine harness with a faked tool-context —
these run without real agents; Scenario 1–3 are the live acceptance checks.
