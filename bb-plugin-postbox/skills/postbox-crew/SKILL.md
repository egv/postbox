---

name: postbox-crew
description: Configure Postbox for a project and start/drive crews — the in-repo `.postbox/crew.yaml` (worker cap + per-role overrides), the plugin's engine setting, and how to launch a self-driving planner/worker/reviewer crew. Use when asked to "configure Postbox", "set up a crew", "change crew workers/roles/model", edit `.postbox/crew.yaml`, or "start a crew" for this repo.
---

# Configuring Postbox & running crews

When a task reaches the ordinary review cap, inspect `crew_status.reviewRecoveries`.
A pending recovery is coordinator work: diagnose the exact failed review and
source, then use `crew_recover_review` with that review ID, current revision, a
stable key, action `retry`, and concrete guidance/tests. This grants one extra
correction per task, preserves history and dependencies, and still requires an
independent current-attempt SHIP. Use `escalate` for owner choices or missing
authority. Never reopen cap-parked work through a new planner graph request or
resume a manual pause. Only the operator can do that explicitly. Rework claims
include `reviewFeedback`; workers and reviewers must include `expectedAttempt`
from the current task, especially after coordinator recovery. Unknown planner
dispatch requires inspection; it does not authorize duplicate launches.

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
   - Engine connection changes require a plugin reload.
   - With an external `engineToken`, panel/start calls use that credential's actor
     and permissions. Native member tools are disabled; use per-member
     authenticated HTTP/MCP credentials to drive external crews.
   - `hideCrewThreads` defaults to true. Set it false to reveal crew members;
     changing it reconciles them automatically. Manual visibility changes are
     overridden by this global preference, while manual titles and parents are
     preserved. Open hidden members from the run’s Members list; their agents
     and crew tools continue to work.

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
  - `host` — optional BB machine/host name or id (from `bb machine list`, must be a registered source on the BB project). Routes members of this role to that host via `bb thread spawn --host`. Planners can also set per-task `host` in `crew_submit_plan` / `crew_amend_graph`, and reviewers automatically share the worker's host and worktree environment.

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
  composer. No repo path is needed. The embedded native agent tool resolves
  this thread's repo and supervises by default. Set `supervision: required` to
  refuse an unbound launch or `supervision: off` for an ordinary run.
- **From the CLI (any repo):**
  ```bash
  bb postbox crew "<brief>" --repo <path> [--project <id>] [--workers N] \
    [--isolation shared|worktree] \
    [--model-planner X --model-worker Y --model-reviewer Z] [--supervision auto|off]
  ```
  The engine spawns members with `bb thread spawn`, which **requires a bb
  project**. It auto-resolves the project from `--repo` (and from the calling
  thread for a chat start). Pass `--project <id>` only when the repo is a git
  worktree whose path is not a registered project source — `bb project list`
  shows the ids.
  CLI launches are unbound. The forwarded CLI thread and project IDs do not
  authorize ownership, so `--supervision required` fails before creating a run.

Watch progress in the **Postbox** sidebar panel (task graph, members, review
decisions; Pause / Resume / Cancel / Steer).

## Crew questions in the launching chat

On a Postbox input wake, use `postbox_input_query`. Inspect the exact question,
run, current hold and available technical evidence. Investigate technical
facts and act under authority already provided before asking the human.
Bring a genuine permission or product choice to the human in this chat with
the specific decision and evidence. Use `postbox_input_defer` while waiting
for that decision, then end the turn. Reply through `postbox_input_reply`
with guidance or a refusal under existing authority. A reply carries no graph
edit, retry, acceptance or manual resume authority.

For a diagnostic `kind: notice`, use `postbox_input_defer` with `action: dismiss`,
a reason, a fresh key, the run and item IDs, and their current revision/version
to silence this episode. Dismissal is not available for questions. It does not
resume work, resolve a blocker, or acknowledge a SHIP. If the condition clears
and later recurs, it gets a new notice. Done and stopped runs do not wake you
for diagnostics; a stop can still appear in the inbox. Real follow-ups remain
separate and require their own disposition.

For protected planning, use `postbox_pause_crew` and `postbox_resume_crew`
from this chat. Resume releases the manual pause. The asking member still
acknowledges the exact answer, requests continuation, then commits its
original phase output. Inspect the run if Start or a phase output returns an
uncertain response. An unresolved launch needs inspection before replacing it.

## Acting on owned follow-ups

When Postbox wakes your originating supervisor thread, call `postbox_supervision`
and act on its unresolved duties. Review the exact SHIP or blocker and inspect
the consumer's current task, attempt and workspace. A wake or inbox
acknowledgment leaves the duty open. If dispatch is UNKNOWN, inspect the
original launch before trying a replacement.

For **failed turns after confirmed dispatch**, paginate `postbox_supervision` through
`cursor: null` and inspect `runs[].blockedMembers` even when a run is `executing`
and `unknownDispatch` is false. Each entry identifies a member, thread, sanitized
cause, last observed request (when available), queued work and up to 20 relevant
current tasks/attempts. These are member incidents, not review verdicts or SHIP
follow-ups. One incident gets one supervisor wake, not one per failed retry.

Check the thread and current task before recovery. If work is queued or already
running, inspect it instead of sending a second retry. For `throttled`, wait for
backoff; for `quota_exhausted`, first restore capacity or obtain authorization
for a compatible model override on that **same thread**. Editing repo defaults
does not change a pinned run. Only with retry/spend authority, use BB's Retry
on that thread or `bb thread retry <threadId> --turn <requestId>` for its current
failed request. Never reopen the task or replace the reviewer for this. Resume
with the original checkout, attempt, and any `crew_input_query` continuation.
The incident clears on successful same-thread completion or accepted phase output;
only a valid independent review counts as a verdict. Postbox does not schedule
provider retries or cancel retries owned by BB.

If you already have Git authority as the originating owner, perform the
technical follow-through under that authority. Use `postbox_link_handoff` to
pin the source SHIP duty, parked consumer, reviewed patch digest and base, and
both workspaces. Publish the reviewed artifact and use
`postbox_advance_handoff` to record its commit. Transfer that exact artifact
into the consumer workspace, run the relevant checks there, and record the
publication receipt, checked commit, passing evidence and guidance before
requesting continuation. These are your attestations of what you checked.
Continue the same run through the handoff when its guards permit.

Escalate a genuine permission or behavior decision with reason and evidence.
An escalated handoff keeps its gate until you explicitly cancel it. Cancellation
leaves the consumer parked. Use `postbox_resolve_followup` for the remaining
duties when their disposition is known. Git permissions stay with the existing
owner, and crew writers and reviewers must follow their existing publication
restrictions.

## Recovering a parked task

A `needs_human` task can be retried in the same paused or executing run. In the
run details panel, enter nonempty guidance and optionally a nonempty replacement
description for the parked task, then select **Retry task**. Guidance reaches
the next worker and is recorded in activity; earlier attempts and reviews remain
available. A paused run stays paused: use **Resume run** after the retry.
Executing runs schedule the retry automatically when its dependencies permit.

Non-interactively, call `postbox_crew_retry_task` with `crewRunId`, `taskId`,
`guidance`, and optional `description`; the equivalent HTTP operation is
`POST /v1/crew/runs/:id/tasks/:taskId/retry` with the latter two fields in the
body. Reviewers should use each task's `awaitingReview` status to distinguish
pending reviews from already shipped work.

## Discovering overlapping crews

An optional `territory` on crew start declares repository-relative path prefixes.
The coordinator may set it once after planning using
`postbox_crew_set_territory`; prefixes must not be absolute, escape with `..`,
or contain globs. Call `postbox_crew_registry` with `repoPath` to list active
crews for the same repository and tenant, or `postbox_crew_overlaps` with
`crewRunId` to find peers with overlapping declared prefixes. HTTP equivalents
are `GET /v1/crew/projects/registry?repoPath=...` and
`GET /v1/crew/runs/:id/overlaps`. Overlap is informational and does not enforce
reservations or negotiate work.

## Constraints to know

- Crew work stays in the working checkout — agents do **not** auto-commit, branch,
  or open PRs. You commit.
- File reservations are advisory coordination between crew members.
- `--isolation worktree` runs the crew in a fresh git worktree instead of the repo.

## Notes / troubleshooting

- Engine HTTP routes are under the **`/v1`** prefix (e.g. `…/v1/crew/runs`); an
  un-prefixed path 404s.
- If a member fails to spawn (e.g. a missing/invalid project), it is marked
  **dead** with the reason on the run timeline, and a run whose planner can't
  spawn goes to **failed** — it no longer sits silently in `planning`.

## Finished crew threads

Finished and stopped crews' settled, safe threads are archived automatically,
while conversation history and crew records remain. In the Postbox crew list,
select **Clean finished threads** to process the backlog and see archived,
skipped and failed counts. Pinned, active, queued, interaction-blocked and
unsafe or unknown worktree threads are retained. Retry after resolving a skip.

For noninteractive use, invoke the Postbox plugin RPCs
`previewFinishedCrewThreads` and `cleanupFinishedCrewThreads` with `null` input
through the BB SDK. Preview is read-only; cleanup rechecks eligibility. The
response includes counts, up to 100 per-thread outcomes and an omitted count.
With an external engine, direct engine changes outside the brief creation retry
window require a later native or Postbox event or plugin restart for title and
grouping refresh; manual cleanup can still process finished threads.

For a historical inventory, an operator may place a trusted version 1
`crew-history.json` beside the plugin storage database. A missing file is normal;
invalid or unreadable data is reported as an error. Choose **Preview finished
threads** to see eligible members and a coverage count of visible unarchived
Postbox-looking threads, including unmatched candidates. Unmatched titles never
authorize cleanup. The `auditCrewThreadCoverage` plugin RPC takes `null` and
returns bounded unmatched IDs and titles with full counts. The catalog is a
read-only membership snapshot and does not import orchestration state.


## Missing prerequisites after plan submission

- A worker reports `outcome: "failed"` with a structured `blocker`: `kind` is
  `technical_dependency`, `owner_decision`, or `execution_failure`; provide the
  actual `reason`, source `references`, retained `evidence`, and optional
  `suggestedPrerequisite`. A technical report releases the claim and asks the
  planner to update this run. It does not approve new scope.
- A supervisor/operator uses **Request change** in the panel, or the HTTP/MCP
  request operation. A live planner can use `crew_request_change` with bounded
  `affectedTaskIds`, scope rationale, evidence and an explicit in-scope
  assessment. Currently claimed work must first be safely yielded by its worker;
  completed work cannot be rewritten. Unknown scope needs an operator decision.
- The planner reads `crew_status` for the request ID and current `revision`, then
  calls `crew_amend_graph` with an idempotency `key`, `requestId`,
  `expectedRevision`, in-scope assessment, new `tasks` and additive `edges`. Use
  full task IDs (`runId:taskId`). Each added node must be a prerequisite of an
  authorized affected task. Cycles, missing/foreign IDs and unsafe rewrites are
  rejected atomically. Never resubmit a replacement whole plan.
- Only independent SHIP for the current attempt satisfies a dependency. Put
  implementation children after their design's accepted review; worker-completed
  or documented work alone cannot unblock them. Prior SHIP work and histories
  stay intact. A paused run still requires explicit **Resume**.
- Retry an uncertain response with the exact same key and payload. After a
  definite revision conflict, read fresh status, reassess and use a new envelope.
  Reusing a key with changed content conflicts. The panel handles this distinction
  while retaining form input.
- Operator decisions use the panel, HTTP, or `postbox_crew_decide_change` over
  MCP with the existing tenant/operator identity. A crew member cannot act as
  the operator. `postbox_crew_request_change` and `postbox_crew_amend_graph` are
  the corresponding MCP request and planner operations.

A known accepted upstream artifact can be represented by a same-run verification
task with source and acceptance evidence, independently reviewed before its
dependent continues. Postbox does not discover arbitrary GitHub issues or import
foreign run tasks. This flow adds no shared-user agent pool or new identity model.

Build and test engine changes in isolation; deploy a shared embedded-engine
update in a coordinated window, keeping active crews running until then.

## Attempt identity and retries

Send `expectedAttempt` from the task actually claimed or inspected when calling
`crew_report_outcome` / `crew_submit_review` (and the matching MCP operations).
A supplied stale attempt conflicts without applying its result to a new attempt.
Older unversioned callers retain their legacy behavior and cannot establish
provenance for a delayed message after a new claim/completion.

Manual retry supports paired `key` / `expectedRevision` for an uncertain-response
replay. Keep the same payload/key for an identical retry. A definite conflict
requires a fresh status/action. An unresolved structured decision/planner request
must be resolved through that flow before manual retry.

### Missing crew-start response

Start is non-idempotent. If its response is missing, query `postbox_supervision`
in the originating thread, paginate all results, and inspect the original run
and native dispatch. Continue the original when identified; do not automatically
resend Start or launch a replacement while unresolved. An empty page, planning
state or `unknownDispatch=false` is not proof that no planner started. A new
Start call requests a new launch, even with identical arguments. UNKNOWN native
dispatch remains a separate admission fence.

## Configure Advisor/Council consultations

Optional `.postbox/crew.yaml` block (separate from executable `roles`):

```yaml
consultations:
  advisors:
    architecture:
      provider: configured-provider
      model: exact-configured-model
      reasoningLevel: high
      prompt: Inspect the causal and authority boundaries.
      tags: [architecture]
  advisor: architecture
  council: [architecture] # Explicitly degraded one-seat preset; normal is 2–3.
```

Pins above illustrate the schema, not provider availability. Maximum16 profiles,
Council hard cap4; provider/model/reasoningLevel are required. Explicit requested
profiles win, then the mode's preset, then deterministic contrast/rank selection.
An explicit count must equal a named roster's length. Unknown explicit keys or
invalid config fail. Profiles are never workers/reviewers. Settings cap/role saves
preserve this block. Provider IDs and SDK `family` grouping do not establish model
lineage or vendor independence. Current production metadata is unknown, and every
missing/unknown seat is reported; no silent substitution occurs.

Use `postbox_consultation_prepare` with a self-contained question and exact source
refs. Native tools are available to the operator and coordinator with thread-scoped
ownership. CLI grammar:
`bb postbox consultation <prepare|get|cancel|start|progress|challenge|finish|stop|reconcile> '<JSON object>' --actor <local-actor>`.
Forwarded CLI context does not replace --actor. Paths name the engine host. With
an external bearer, credential identity wins. At most16 prepared packets per owner;
cancel preserves evidence and frees a prepared slot. The same prepare key returns
current lifecycle state before config/cap checks, even after cancellation/reopen.

Ordinary execution uses fresh normal BB agents. Analysis-only prompts are instructions;
filesystem/tools/peer isolation is **not enforced**. Configure the plugin's
`consultationHostId` with the SDK host ID whose filesystem hosts the embedded
engine. Native start binds the calling thread's project/environment; HTTP/MCP/CLI
start requires `{id,projectId,environmentId}`. The target must match the configured
engine host and preparation's canonical repo. External engines without an adapter,
blank host binding, and no-spawn mode return501 before dispatch. Native external start refuses locally;
use authenticated HTTP with explicit destination for an external executor. Same path strings
on another host do not match. A central server cannot prepare a remote caller's
filesystem through this same-host adapter.

Use `postbox_consultation_start` with `{id,key?,maxPasses?}` (native context is
injected), then `progress` with `{id}` for one finite observation. Named profiles
win; otherwise actual BB project defaults are used. Unknown upstream vendor/model
identity stays explicit. Known unavailable named seats are reported, with no silent
default substitution. Pass1 is blind; `challenge` sends only <=5 curated disputed
claims to the same advisors, default2/hard3 passes. `finish` records coordinator
synthesis, never SHIP/acceptance/task/retry authority. Keyed commands also require
`key,expectedRevision`; challenge adds `claims,reason,sources`, finish adds
`synthesis`, stop adds `reason`. See specs/031-advisor-council/ordinary-agents.md
for exact contracts. Use stop before cancelling a running preparation.

Timeout does not prove that a dispatch failed. Unknown delivery retains its
reservation across restart and is never automatically resent. Replaying the same
key retrieves current state. `reconcile` records a proposed thread ID for audit;
it grants no read/control. Only an authentic spawn result grants controller
ownership. Threads remain visible, outside crew member/organizer cleanup. Disposal
detaches them; it does not mean stopped. Settlement is SDK-observed, not OS process
exclusion. Owner decisions remain with the coordinator/human; no030 integration.
Native tools reject shared external bearer identity; consultation MCP is local-mode
only, with authenticated HTTP available in multi mode. No live-provider acceptance
is claimed by fakeSDK tests.


Panel cap/role saves use POST /v1/crew/projects/config/preserve to retain the
latest consultation subtree, including edits made after the panel opened.
An older external engine must refuse that route; there is no replacement-PUT
fallback. The matching local MCP operation is postbox_config_preserve; multi-mode
stdio refuses unverified ownership. Explicit full config replacement remains
available through the existing HTTP PUT. Invalid raw fields and oversized final
YAML fail before truncation. String limits follow JSON Schema Unicode code points,
with separate UTF8 request/file limits.

Cap-only settings saves retain loaded executable provider/reasoning pins, including explicit inherited-pin clears. Candidate roles are resolved against the tenant roster before any file replacement; missing custom kinds fail while the prior config remains readable.

## Reusing owned Go caches

When the separately configured storage capability is available, call
`crew_storage_acquire` with a stable request key and current storage registry
revision. Use the returned `GOCACHE` explicitly for that command; do not create a
new private cache for each task/review/attempt. Pool identity follows your actual
member workspace. Release the use lease explicitly after use; expiry does not
prove a producer has stopped. Keep accepted source/output/evidence outside the
mutable cache and pin retention references when needed. Scratch/build-output
sharing is not supported. The feature does not change existing commands or
global Go settings and does not support automatic/manual deletion on this host.
`unsupported_host_fence` cannot be bypassed by idle status, TTL or a setting.
