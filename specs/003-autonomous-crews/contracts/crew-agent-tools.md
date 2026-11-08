# Crew agent tools (plugin → engine), and role briefs

The `bb-plugin-postbox` plugin contributes these **bb agent tools** to crew
threads. Each handler resolves the **calling thread id → crew member** (by the
member's `bbThreadId`, D2) and calls the existing 001 engine endpoint **as that
member's actor**. The agent never passes its own actor id; identity comes from
the thread. A non-member thread (or wrong role) is rejected by the engine's
existing authorization.

## Tools

| Agent tool | Role | → Engine op (001) | Input (from agent) |
|------------|------|-------------------|--------------------|
| `crew_submit_plan` | planner | `PUT /crew/runs/{id}/plan` | `tasks: [{id, description, dependsOn?}]` |
| `crew_claim_task` | worker | `POST /crew/runs/{id}/tasks/claim` | — (returns a task or "none") |
| `crew_report_outcome` | worker | `POST /crew/runs/{id}/tasks/{taskId}/outcome` | `taskId, outcome: completed\|failed, note?` |
| `crew_submit_review` | reviewer | `POST /crew/runs/{id}/tasks/{taskId}/reviews` | `taskId, decision: SHIP\|NEEDS_WORK\|MAJOR_RETHINK, feedback` |
| `crew_status` | any member | `GET /crew/runs/{id}` | — (its run's task graph / members / reviews) |
| `crew_heartbeat` | any member | `POST /presence/heartbeat` | `currentActivity?` |
| `crew_reserve` / `crew_release` | worker | `POST/DELETE /reservations` | `path` (reserve before edit) |

- The `{id}` (run id) is inferred from the caller's member, not passed by the agent.
- Outputs are the engine responses (task, run view, etc.), surfaced to the agent.
- Errors are returned as structured, actionable messages (e.g. "not your task",
  "path already reserved") so the agent can adapt.

## Role briefs (spawn prompt, per role)

Delivered in the spawn prompt (extends the existing `BbCliSpawner` prompt).
Parameters: `{ runId, workingContextPath, brief }`.

- **Planner**: "Explore `{workingContextPath}` and the brief: `{brief}`. Produce a
  minimal, correct task graph and call `crew_submit_plan`. Then stop."
- **Worker**: "Loop: `crew_claim_task`. If you get a task, `crew_reserve` the
  files you'll touch, make the change in `{workingContextPath}`, **run the
  project's checks (build/tests)**, then `crew_report_outcome` completed (if they
  pass) or failed. `crew_heartbeat` periodically. When no task is returned, stop.
  Never edit outside `{workingContextPath}` or a path you haven't reserved."
- **Reviewer**: "Loop: check `crew_status` for completed tasks awaiting review;
  inspect the work and `crew_submit_review` SHIP / NEEDS_WORK / MAJOR_RETHINK with
  specific feedback. You may not review your own work. Stop when the run ends."

## Starter CLI

`bb postbox crew "<brief>" --repo <path> [--workers N] [--isolation shared|worktree] [--model-planner X --model-worker Y --model-reviewer Z]`

- Validates brief + repo; POSTs to `POST /crew/runs` (real spawner); prints the
  `runId` and a panel deep link. Rejects missing/invalid input, starting nothing.
