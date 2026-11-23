---
name: postbox-crew
description: Configure Postbox for a project and start/drive crews — the in-repo `.postbox/crew.yaml` (worker cap + per-role overrides), the plugin's engine setting, and how to launch a self-driving planner/worker/reviewer crew. Use when asked to "configure Postbox", "set up a crew", "change crew workers/roles/model", edit `.postbox/crew.yaml`, or "start a crew" for this repo.
---

# Configuring Postbox & running crews

Postbox marshals bb agents into **crews** (planner → workers → reviewer) that
turn a brief into a task graph, run it in parallel, and review it to done. The
engine runs **embedded in the bb plugin process** — there is no daemon to start
(feature 013).

## Two places configuration lives

1. **Plugin setting `engineBaseUrl`** — leave it **blank** (the default): the
   engine runs in-process. Only set it to point at an *external* engine (the
   remote / multi-user opt-in).
   - `bb plugin config postbox` — show settings.
   - `bb plugin config postbox set engineBaseUrl <url>` / `... unset engineBaseUrl`.
   - After changing settings, reload the plugin.

2. **Per-project `.postbox/crew.yaml`** (committed, in the repo) — read when a
   crew starts (feature 010). **This is the main thing you configure per project.**
   The Settings panel edits this same file, so there is no drift — editing the
   file by hand and editing it in the UI are equivalent.

## `.postbox/crew.yaml` schema

A mapping with two optional top-level keys:

- `maxParallelWorkers: <positive int>` — this project's worker cap. Omitted →
  default **4**. A global hard cap (**16**) always applies, so a run can never
  spawn hundreds of agents.
- `roles:` — a mapping of **role key → overrides**. Each entry is a *patch* over
  the matching global role; set only the fields you want to change. Built-in keys
  are `planner` (coordinator), `worker`, and `reviewer`; you may also add custom
  keys (which must be `worker`- or `reviewer`-kind). Patch fields (all optional):
  - `label` — display name.
  - `kind` — `coordinator` | `worker` | `reviewer`. A built-in's kind cannot
    change; a custom role cannot be `coordinator`.
  - `description` — short summary.
  - `prompt` — the role's system prompt (what this role should do).
  - `provider` — a bb provider id (e.g. `claude-code`, `codex`). Omit to use the
    project's remembered provider. Set it to **mix providers in one crew** (e.g.
    coordinator/reviewer on `claude-code`, workers on `codex`) — required when a
    role's `model` belongs to a different provider than the project default, or bb
    resolves the model against the wrong provider and the thread errors.
  - `model` — a model id, or omit/null to use the default. Use the ids from
    `bb provider models <provider>` exactly, **including bracket suffixes** like
    `opus[1m]` or `claude-fable-5[1m]` (the 1M-context variants).
  - `reasoningLevel` — a reasoning level the model lists (e.g. `low`, `medium`,
    `high`, `xhigh`, `max`); omit to use the model's default. Passed through to
    `bb thread spawn --reasoning-level`.
  - `tags: [..]` — capability tags used to route tasks to roles (feature 007).

### Example

```yaml
# .postbox/crew.yaml — crew config for this repo
maxParallelWorkers: 6

roles:
  # Mixed-provider crew: coordinator/reviewer on claude-code, workers on codex.
  worker:
    provider: codex
    model: gpt-6.1-terra
    reasoningLevel: xhigh
    prompt: >
      Implement one task at a time. Reserve files before editing. Run
      `make test && make lint` before reporting a task completed.
    tags: [implementation]
  reviewer:
    provider: claude-code
    model: claude-fable-5[1m]
    reasoningLevel: high
    prompt: >
      Review each completed task against the brief. SHIP only if tests pass and
      the change is minimal; otherwise NEEDS_WORK with specific feedback.
  # A custom extra worker role, routed by tag:
  docs-writer:
    kind: worker
    label: Docs writer
    description: Writes and updates documentation.
    tags: [docs]
```

To change config: edit the file (then commit it) or use the Settings panel —
either way it is the single source of truth, applied the next time a crew starts.

## Starting a crew

- **From chat (this thread's repo):** ask the agent to "start a Postbox crew to
  do X" (it calls the `postbox_start_crew` tool), or type `/crew <brief>` in the
  composer. No repo path needed — it resolves this thread's repo.
- **From the CLI (any repo):**
  ```bash
  bb postbox crew "<brief>" --repo <path> [--project <id>] [--workers N] \
    [--isolation shared|worktree] \
    [--model-planner X --model-worker Y --model-reviewer Z]
  ```
  The engine spawns members with `bb thread spawn`, which **requires a bb
  project**. It auto-resolves the project from `--repo` (and from the calling
  thread for a chat start). Pass `--project <id>` only when the repo is a git
  worktree whose path is not a registered project source — `bb project list`
  shows the ids.

Watch progress in the **Postbox** sidebar panel (task graph, members, review
decisions; Pause / Resume / Cancel / Steer).

## Constraints to know

- Crew work stays in the working checkout — agents do **not** auto-commit, branch,
  or open PRs. You commit.
- File reservations are advisory coordination between crew members.
- `--isolation worktree` runs the crew in a fresh git worktree instead of the repo.

## Resume one worker refusal after a human decision (embedded engine only)

For an unreviewed first attempt parked by its worker, obtain the owner decision. Set `workerDecisionApproval` to the exact `OPERATOR_THREAD/RUN_ID/TASK_KEY/WORKER_FAILURE_EVENT_ID`, then run `bb postbox resolve-decision RUN_ID TASK_KEY WORKER_FAILURE_EVENT_ID 'owner decision, acceptance and limits'` in that non-member operator thread. Clear the setting immediately. Verify the original run has an actual worker claim. This action consumes only that refusal, requires a human-paused run with shipped dependencies and no runnable work, and leaves sibling tasks, reviews, and limits alone. It is not a review retry. An interruption after the audited transition leaves a ready task for ordinary Resume.

## Reopen one exhausted review (embedded engine only)

For a human-authorized repair, the operator can reopen **one** task parked by `NEEDS_WORK` at the run's review limit. This does not reset the attempt or cap, approve the candidate, or reopen a worker refusal. The run must be paused for human decisions with no other runnable work. All prerequisites must have shipped.

1. Read the independent finding and obtain approval for the specific repair scope. In plugin settings, set `reviewReopenApproval` to the exact `OPERATOR_THREAD/RUN_ID/TASK_KEY/PARKED_ATTEMPT` (the task key is plan-local). Blank disables the action.
2. In that non-crew BB thread in the run's project, use `bb postbox reopen-review RUN_ID TASK_KEY PARKED_ATTEMPT 'approved scope and acceptance'`. The scope is appended to the selected task for its next claimant. There is no crew tool or engine HTTP endpoint for this operation.
3. Clear `reviewReopenApproval`. Inspect the run for the new claim. A successful command is not a claim or review. If the process stops after the durable reopen but before scheduling, the run will be paused with the selected task ready: use ordinary Resume, not a second approval.

## Notes / troubleshooting

- Engine HTTP routes are under the **`/v1`** prefix (e.g. `…/v1/crew/runs`); an
  un-prefixed path 404s.
- If a member fails to spawn (e.g. a missing/invalid project), it is marked
  **dead** with the reason on the run timeline, and a run whose planner can't
  spawn goes to **failed** — it no longer sits silently in `planning`.
