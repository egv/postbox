# Feature Specification: Autonomous (Self-Driving) Crews

**Feature Branch**: `003-autonomous-crews`

**Created**: 2026-11-08

**Status**: Draft

**Input**: User description: "Make crews run themselves. Today Postbox spawns planner/worker/reviewer bb agents and exposes the orchestration protocol, but a human/script must call it. This feature gives each spawned agent Postbox's tools and a role-specific instruction so it autonomously does its job — planner explores the repo and submits a task graph; workers loop claim→work→report; reviewer reviews and returns SHIP/NEEDS_WORK/MAJOR_RETHINK — coordinated by the existing engine until the run reaches done (or stops at the cap / on cancel). Add a one-liner/`/crew` starter so the operator just gives a brief + repo. Builds on 001 (orchestration + spawner) and 002 (panel); keeps their behavior unchanged. Agents act within the run's working context; existing file-reservation + liveness/recovery apply; bounded by the iteration cap and operator pause/cancel."

## Product Description

Postbox can already *orchestrate* a crew — it spawns planner/worker/reviewer bb
agents, tracks a task graph, runs waves, and runs a review loop — and you can
watch it in the sidebar panel. The missing piece is **autonomy**: today the
spawned agents don't actually drive the run; a human or script has to make the
"submit plan / claim task / report done / review" calls for them. Watching a
crew only worked because we puppeteered it.

This feature closes that gap. When Postbox spawns a crew member, it hands that
bb agent two things: **the Postbox tools** (so it can talk to the run) and a
**role brief** (so it knows what to do). From there the crew drives itself:

- the **planner** explores the target repo and the project brief, then submits a
  task graph;
- each **worker** loops — claim a ready task, do the actual work in the repo,
  report it completed or failed;
- the **reviewer** looks at completed work and returns SHIP, NEEDS_WORK, or
  MAJOR_RETHINK;

…all coordinated by the existing engine, wave by wave, until the run reaches
**done** (or stops at the review-iteration cap, or when the operator cancels).

It also makes **starting** a crew trivial: instead of crafting an API call, the
operator gives a **brief + a repo** through a one-liner (a `/crew`-style starter)
and the crew takes it from there, visible live in the Postbox panel.

This builds strictly on top of features 001 (the orchestration engine + the
bb-agent spawner) and 002 (the sidebar panel) and **changes neither** — it adds
the agent-side wiring (tools + role briefs + the spawn integration) and the
starter. Safety comes from the machinery that already exists: agents work inside
the run's working context (a shared checkout or an opt-in per-worker worktree),
file reservations stop two workers clobbering the same file, liveness detection
re-queues a dead agent's task, and the whole thing is bounded by the review cap
and by operator **pause / cancel / steer**.

## Clarifications

### Session 2026-11-08

- Q: How do spawned agents get Postbox's tools? → A: **Each crew thread is spawned with the Postbox MCP server attached** (per-thread, pointing at the engine) — scoped to the crew, no project-wide/global MCP change.
- Q: What happens to the code the crew produces? → A: **Changes are left in the run's working checkout/worktree** for the operator to review; **no auto-commit, branch, or PR in v1**.
- Q: When is a worker's task "done"? → A: **The worker must make the change AND run the project's available checks (build/tests); it reports `completed` only if they pass** — the reviewer is a second gate. If a project has no runnable checks, the change alone suffices.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A crew runs itself from a brief (Priority: P1)

As an operator, I want to give Postbox a project brief and a repo and have the
spawned crew plan, implement, and review the work on its own until it's done, so
I get a finished, reviewed change without hand-driving any protocol.

**Why this priority**: This is the entire point of the feature — the difference
between "the engine can be driven" and "the crew drives itself." Without it,
nothing else matters.

**Independent Test**: Start a run against a small sample repo with a simple
brief. Without any manual protocol calls, observe the planner produce a task
graph, workers complete the tasks in dependency order, the reviewer SHIP the
work, and the run reach **done** — with the resulting changes present in the
working context. Watchable in the panel.

**Acceptance Scenarios**:

1. **Given** a brief and a repo, **When** a run is started, **Then** a spawned
   planner agent — with no human intervention — submits a valid task graph and
   the run moves to executing.
2. **Given** ready tasks, **When** worker agents run, **Then** each autonomously
   claims a ready task, performs the work in the repo, and reports an outcome,
   respecting dependency order and the concurrency limit.
3. **Given** completed work, **When** the reviewer agent runs, **Then** it
   autonomously records SHIP / NEEDS_WORK / MAJOR_RETHINK, and NEEDS_WORK sends
   the task back for rework until SHIP or the iteration cap.
4. **Given** all tasks reach a terminal state, **When** the last review lands,
   **Then** the run reaches **done** with a summary and the produced work is in
   the working context — with zero manual protocol calls made by a human.

---

### User Story 2 - Start a crew with a one-liner (Priority: P1)

As an operator, I want to start a crew with a single command/action giving just
a brief and a repo, so I don't have to assemble an API request.

**Why this priority**: "It just works" requires an easy on-ramp; a brief+repo
starter is how an operator actually kicks off US1. Pairs with US1 as the MVP.

**Independent Test**: Run the starter with a brief and a repo path; confirm a run
is created and begins autonomously (as in US1), and that the run id / link is
returned so it can be opened in the panel.

**Acceptance Scenarios**:

1. **Given** a brief and a repo path, **When** the operator invokes the starter,
   **Then** a crew run is created and begins running autonomously, and the
   operator is given a way to open it in the panel.
2. **Given** optional settings (e.g. concurrency, isolation, per-role model),
   **When** provided to the starter, **Then** they are applied to the run; when
   omitted, documented defaults are used.
3. **Given** a missing or invalid brief/repo, **When** the starter is invoked,
   **Then** it fails fast with a clear message and starts nothing.

---

### User Story 3 - Autonomy is robust to agent failure (Priority: P2)

As an operator, I want a crew to keep making progress (or stop cleanly and tell
me) when an individual agent stalls, dies, or can't complete a task, so a single
bad agent doesn't silently hang the whole run.

**Why this priority**: Autonomy without recovery is fragile. It reuses 001's
liveness/recovery, but this feature must prove it works with *real* self-driving
agents, not puppeteered ones.

**Independent Test**: During an autonomous run, kill a worker mid-task; confirm
its task is re-queued and picked up by another worker. Have a worker report a
task it genuinely cannot complete as failed; confirm the run handles it
(dependents halt and are reported) rather than hanging.

**Acceptance Scenarios**:

1. **Given** a worker that stops responding mid-task, **When** it is detected as
   dead, **Then** its claimed task is re-queued and another worker can take it,
   and the run continues.
2. **Given** a task an agent cannot complete, **When** it reports failed, **Then**
   dependents are halted and reported, and the run stops cleanly (not hanging) at
   a terminal state with a summary.
3. **Given** a review loop that never converges, **When** the iteration cap is
   reached, **Then** the task is parked as needs-human and the run completes/stops
   with that recorded — the agents never loop forever.

---

### User Story 4 - Operator stays in control during autonomy (Priority: P2)

As an operator, I want pause, cancel, and injected guidance to actually affect
the running agents, and I want the agents confined to the run's working context,
so an autonomous crew is never a runaway.

**Why this priority**: Autonomy is only acceptable if the human can stop and
steer it, and if agents can't act outside the sandbox. Safety-critical, but
builds on US1.

**Independent Test**: Start an autonomous run; pause it and confirm workers stop
claiming new tasks while in-flight work settles; resume and confirm it continues;
inject guidance and confirm agents take it into account on subsequent work;
cancel and confirm agents stop and the run ends safely. Confirm agents only
touch files inside the run's working context.

**Acceptance Scenarios**:

1. **Given** an executing autonomous run, **When** the operator pauses it,
   **Then** agents stop starting new tasks; **When** resumed, **Then** they
   continue.
2. **Given** a running crew, **When** the operator cancels, **Then** the agents
   stop and the run reaches a safe terminal state with no dangling claimed tasks
   or held reservations.
3. **Given** injected guidance, **When** agents next act, **Then** the guidance is
   available to them and reflected in subsequent work.
4. **Given** the run's working context, **When** agents act, **Then** their file
   changes stay within that context and respect file reservations (no two agents
   editing the same file at once).

---

### Edge Cases

- **Planner produces a bad/empty/cyclic plan**: the run fails fast with a clear
  reason (reusing existing plan validation), rather than executing a broken graph.
- **Agent fails to start or never joins**: detected and reported; the run degrades
  (fewer workers) or fails cleanly rather than hanging.
- **Agent misbehaves against the protocol** (e.g. claims nothing, reports an
  unknown task, reviews its own work): rejected by the engine's existing
  authorization/validation; the run is not corrupted.
- **Repo has no obvious work / brief is trivial**: the planner may produce a
  minimal or single-task plan; the run still completes cleanly.
- **Long-running task**: liveness heartbeats keep a legitimately-busy agent from
  being reaped; only truly stalled agents are recovered.
- **Operator pauses mid-task**: the in-flight task is allowed to finish or is
  left claimed safely; no new work starts until resume.
- **Concurrent edits to the same file**: prevented by reservations; a blocked
  worker waits or works elsewhere rather than clobbering.
- **Work product disposition**: the produced changes remain in the working
  context for the operator to review (see Assumptions) rather than being
  auto-committed or pushed.

## Requirements *(mandatory)*

### Functional Requirements

**Autonomous agents**

- **FR-001**: When the engine spawns a crew member, that agent MUST be given
  access to the Postbox orchestration tools needed for its role (the plan /
  claim / report / review / heartbeat operations it must call). The tools are
  granted via the **Postbox plugin's bb agent-tool surface** (crew-scoped by
  resolving the calling thread to its member); no project-wide or global MCP
  configuration is required. *(Refined from "attach the MCP server" after the
  implementation spike confirmed the agent-tool mechanism — see research D1.)*
- **FR-002**: Each spawned agent MUST be given a role-specific brief that
  instructs it how to act autonomously (planner, worker, or reviewer), including
  the project brief and the location of the run's working context.
- **FR-003**: The planner agent MUST, without human intervention, examine the
  brief and repo and submit a task graph to the run.
- **FR-004**: Each worker agent MUST autonomously loop — claim a ready task, do
  the task's work within the working context, **run the project's available
  checks (build/tests) and report `completed` only if they pass** (or `failed`
  otherwise) — until no claimable work remains for it. When a project exposes no
  runnable checks, making the change is sufficient to report `completed`.
- **FR-005**: The reviewer agent MUST autonomously review completed work and
  record a SHIP / NEEDS_WORK / MAJOR_RETHINK decision for each.
- **FR-006**: An autonomous run MUST progress through planning → execution →
  review to a terminal state (done / stopped / failed / needs-human) with **no
  human making protocol calls**.

**Starter**

- **FR-007**: The system MUST provide a single-step starter that creates and
  begins an autonomous run given a brief and a target repo, returning a reference
  (id/link) the operator can open in the panel.
- **FR-008**: The starter MUST accept optional run settings (at least:
  concurrency, shared-vs-worktree isolation, per-role model) and apply documented
  defaults when they are omitted; it MUST reject a missing/invalid brief or repo
  with a clear message and start nothing.

**Robustness & recovery**

- **FR-009**: An autonomous run MUST recover from an agent that dies/stalls by
  re-queuing its in-flight task for another agent (reusing existing liveness
  recovery), so the run does not hang on a single failed agent.
- **FR-010**: A task an agent genuinely cannot complete MUST be reportable as
  failed, after which dependents are halted and reported and the run reaches a
  terminal state rather than hanging.
- **FR-011**: The review loop MUST remain bounded by the iteration cap; on
  exhaustion the task is parked as needs-human and the run concludes.

**Control & safety**

- **FR-012**: Operator **pause** MUST stop agents from starting new tasks, and
  **resume** MUST let them continue.
- **FR-013**: Operator **cancel** MUST bring agents to a safe stop with no
  dangling claimed tasks or held reservations.
- **FR-014**: Operator **injected guidance** MUST be made available to the agents
  and reflected in their subsequent work.
- **FR-015**: Agents MUST act only within the run's working context, and MUST
  respect file reservations so two agents never edit the same file at once.

**Boundaries & observability**

- **FR-016**: This feature MUST NOT change the existing behavior of feature 001
  (orchestration/engine) or feature 002 (panel); it adds agent-side wiring and the
  starter only.
- **FR-017**: An autonomous run's agent actions (plan submitted, task claimed,
  outcome, review decision) MUST be observable (in the panel and/or logs) so an
  operator can follow and audit what the crew did.

### Key Entities *(include if feature involves data)*

This feature introduces no new persistent domain entities. It reuses feature
001's Crew Run, Crew Member, Task, Review, Presence, and Reservation. The new
conceptual artifacts are:

- **Role brief**: the per-role instruction text given to a spawned agent
  (planner / worker / reviewer), parameterized by the run's brief and working
  context. Transient (delivered at spawn), not a stored entity.
- **Agent tool access**: the set of Postbox operations a spawned agent is granted
  for its role. A capability granted at spawn, not stored data.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: An operator can take a small, well-scoped brief against a sample
  repo to a **done** run with the intended change present — making **zero**
  manual protocol calls.
- **SC-002**: Starting an autonomous run takes a single step (one command/action)
  supplying only a brief and a repo.
- **SC-003**: In an autonomous run, every task is claimed and reported by an
  **agent** (not a human), and dependency order and the concurrency limit are
  never violated.
- **SC-004**: When an agent is killed mid-task during an autonomous run, its task
  is re-queued and the run still completes (or stops cleanly) — 0 runs hang on a
  single dead agent.
- **SC-005**: Every autonomous run reaches a terminal state within its configured
  bounds (no infinite review loops; a review cap is never exceeded).
- **SC-006**: Operator pause/cancel/guidance measurably affect a running
  autonomous crew (pause halts new task starts; cancel ends with 0 dangling
  claims/reservations; guidance is present to agents) in 100% of attempts.
- **SC-007**: Across autonomous runs, agents make **0** file changes outside the
  run's working context, and **0** overlapping edits to a reserved file.
- **SC-008**: Features 001 and 002 are unchanged — their existing test suites
  remain green and unmodified.

## Assumptions

- **Builds on 001 + 002, unchanged.** The orchestration engine, the bb-agent
  spawner, and the panel already exist; this feature wires the spawned agents to
  use them and adds a starter. It changes none of their existing behavior.
- **Agents are bb agents.** Crew members are real bb agents (as in 001); their
  underlying model/provider is bb's configured default unless a per-role model is
  specified. The *quality* of plans/work/reviews is bounded by the agent model;
  this feature guarantees the autonomy mechanics, not optimal output.
- **Work product stays in the working context (v1).** Workers make changes in the
  run's checkout (shared) or per-worker worktree (opt-in); **auto-commit, branch
  creation, and opening a pull request are out of scope for v1** — the operator
  reviews/handles the produced changes. A later feature can add commit/PR.
- **The worker "does the work" by acting as a bb coding agent** in the working
  context (reading/editing files, running the project's checks) — the same way a
  normal bb agent works a task; this feature does not define a new execution
  sandbox beyond the existing working-context + reservation model.
- **Starter form.** The one-liner may be a CLI command and/or a `/crew`-style
  action; the exact surface is chosen at planning time. Either way it reduces
  "start a run" to brief + repo.
- **Scale/bounds inherited from 001.** Up to ~10 concurrent agents; single
  engine; review-iteration cap and operator controls bound the run.
- **Observability via 002 + logs.** Progress is followed in the panel (feature
  002) and/or structured logs; no new dashboard is required.
