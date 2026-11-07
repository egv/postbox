# Feature Specification: Postbox — Agent Message Bus & Crew Orchestrator for bb

**Feature Branch**: `001-agent-message-bus`

**Created**: 2026-11-06

**Status**: Draft

**Input**: User description: "Make something like pi-messages for bb. First it should work for my agents, next it should provide multi-user support. Core: an agent-to-agent message bus. Transport: HTTP API + MCP tool. Stack: TypeScript/Node. A very important part of pi-messages is the **crew**: spawning many agents in different roles and coordinating them while they work on a project — this must be a day-one deliverable."

## Product Description

Postbox lets autonomous bb agents work together — both by **talking to each
other** and by being **marshalled into a crew** that delivers a whole project.

Today, coordinating bb agents means a person relaying text between threads by
hand, with no delivery guarantees, no shared view of who is doing what, and no
way to turn a project brief into parallel work. Getting five agents to build
something together is essentially manual.

Postbox replaces that with a small always-on service exposing the same
operations two ways — a plain HTTP/JSON API and a native MCP tool — so any bb
agent gets these as first-class capabilities with no shell glue:

1. **A message bus.** Every agent has a stable address and a mailbox. It sends
   messages directly to another agent or publishes to a topic that subscribers
   receive; Postbox stores, matches, delivers at-least-once, and tracks
   acknowledgement. This is the substrate everything else rides on.

2. **A crew orchestrator (the headline, day-one).** Give Postbox a project brief
   (a PRD or goal). It spawns a **planner** agent that explores the codebase and
   turns the brief into a task dependency graph; spawns **worker** agents that
   execute the ready tasks in parallel **waves** (a task unblocks as its
   prerequisites finish); and runs a **reviewer** agent that validates completed
   work with a **SHIP / NEEDS_WORK / MAJOR_RETHINK** decision, looping work and
   review with feedback until the project is done or a configured pass-cap is
   hit. While they run, crew members coordinate through Postbox: a shared
   **presence/mesh** (who is online, what each is working on), **file
   reservations** (so two workers never edit the same file at once), and direct
   **messages** between agents. A human can watch the whole run and steer it.

Crew orchestration is built *on top of* the bus — crew members coordinate by
sending and receiving Postbox messages and by reading/writing shared
coordination state (presence, task claims, reservations) through the same
service, so there is a single source of coordination truth.

It is built **agents-first**: every operation is non-interactive, idempotent
where possible, and explicit about errors, so unattended agents and crews can
rely on it. It is built **multi-user-ready**: identity and tenancy are modeled
from the first line of code, so the same system serving one developer's crews
today cleanly isolates many users' and teams' agents tomorrow — without a
rewrite.

This design adapts pi-messenger's crew model (planner / worker / reviewer,
PRD→task-graph, parallel waves, SHIP/NEEDS_WORK/MAJOR_RETHINK review) to bb.
The notable difference: pi-messenger coordinates through the filesystem with no
daemon; Postbox coordinates through one central service, and crew members are
spawned as real bb agents.

## Clarifications

### Session 2026-11-06

- Q: How should Postbox spawn crew members (planner/worker/reviewer) as bb agents? → A: Via the **bb CLI** (e.g. `bb thread`/agent), behind a spawner adapter interface so the launch mechanism can evolve; crew members get real bb thread ids for observability.
- Q: Default workspace isolation for parallel workers editing the same repo? → A: **Shared checkout + file reservations** by default; **git-worktree-per-worker is opt-in** per crew run (no merge step required in the default path).
- Q: Transport for the blocking "wait for new messages" receive? → A: **Long-poll** (a blocking HTTP GET that returns promptly on arrival or after a server timeout); mirrored one-to-one as an MCP tool call.
- Q: Concurrency scale v1 targets (max simultaneous agents/crew members)? → A: **Small — up to ~10 concurrent agents** (single-developer fleet / one crew); design must not preclude scaling later, but v1 optimizes for this and stays single-process with an embedded store.

## User Scenarios & Testing *(mandatory)*

> Priorities reflect the user's directive that crew is a **day-one deliverable**.
> P1 is the day-one set: the crew headline (US1) and the bus foundation it rides
> on (US2). P2 adds the coordination safety layer crews need to scale (presence,
> reservations). P3+ are enhancements.

### User Story 1 - Spin up a crew to deliver a project from a brief (Priority: P1)

As an operator, I want to hand Postbox a project brief and have it spawn a crew
of agents in distinct roles that plan, build in parallel, and review the work
until it's done, so I get a coordinated multi-agent delivery instead of driving
one agent at a time by hand.

**Why this priority**: This is the headline capability and an explicit day-one
requirement. It is the reason the product exists beyond raw messaging. It
integrates spawning, roles, planning, parallel execution, and review into one
vertical slice that delivers the core value.

**Independent Test**: Give Postbox a small, well-scoped brief against a sample
repo. Observe a planner produce a task graph; workers pick up and complete the
ready tasks in parallel waves; a reviewer render SHIP/NEEDS_WORK/MAJOR_RETHINK
on each; the run converge to "done" (or stop cleanly at the pass-cap) with the
resulting changes present. Delivers value: a project brief becomes completed,
reviewed work with no manual relaying.

**Acceptance Scenarios**:

1. **Given** a project brief, **When** a crew run is started, **Then** a planner
   agent is spawned and produces a task graph (tasks with explicit dependencies)
   that is persisted and visible to the operator.
2. **Given** a task graph with independent ready tasks, **When** a wave executes,
   **Then** multiple worker agents run those tasks concurrently (up to the
   configured concurrency limit) and a task becomes ready only after all its
   dependencies complete.
3. **Given** a worker completes a task, **When** the reviewer evaluates it,
   **Then** the result is one of SHIP, NEEDS_WORK, or MAJOR_RETHINK; NEEDS_WORK
   returns the task for rework with feedback, and the review loop repeats until
   SHIP or the configured review-iteration cap is reached.
4. **Given** an autonomous run, **When** all tasks reach a terminal state,
   **Then** the crew run completes and reports a summary (tasks shipped, tasks
   stuck, reviews performed); **and when** the pass-cap is hit first, the run
   stops cleanly and reports what remains.
5. **Given** per-role configuration (model, concurrency, iteration caps),
   **When** a crew runs, **Then** each role is spawned per its configuration and
   defaults apply where unset.

---

### User Story 2 - Direct agent-to-agent messaging with acknowledgement (Priority: P1)

As an operator running several agents, I want one agent to send a message
directly to another and know it was received, so agents (and crew members) can
hand off work and coordinate reliably without me relaying text by hand.

**Why this priority**: This is the irreducible bus primitive the crew rides on
and is independently valuable. The crew headline cannot function without
reliable delivery + acknowledgement; shipping it also gives standalone
agent-to-agent messaging.

**Independent Test**: Register two actors. From A, send a direct message to B via
the HTTP API and via the MCP tool. From B, fetch unacknowledged messages, confirm
both arrive with correct sender/body/id, acknowledge them, and confirm a
subsequent fetch returns nothing.

**Acceptance Scenarios**:

1. **Given** two registered actors A and B, **When** A sends a direct message to
   B, **Then** the send returns a durable message id and B's inbox contains
   exactly that message with A as sender.
2. **Given** a message delivered to B's inbox, **When** B acknowledges it by id,
   **Then** it no longer appears in B's unacknowledged fetch.
3. **Given** B is offline, **When** A sends a message, **Then** it is retained and
   delivered the next time B fetches (no loss because the recipient was offline).
4. **Given** the same send is retried with the same idempotency key, **When** A
   sends twice, **Then** only one message is created.
5. **Given** A sends via MCP and C sends the equivalent via HTTP, **When** B
   fetches, **Then** both are indistinguishable in B's inbox (transport parity).

---

### User Story 3 - Crew coordination: presence/mesh and file reservations (Priority: P2)

As a crew of agents working the same repo, we need to see who is online and what
each is working on, and to reserve the files we're editing, so parallel workers
don't clobber each other's changes.

**Why this priority**: This is the safety layer that lets crews scale beyond
trivial parallelism. A P1 crew run can function on a DAG whose concurrent tasks
touch disjoint files; presence and reservations make real-world parallel work
safe and observable. High value, but the crew headline can demo without it.

**Independent Test**: Have several actors join the mesh and set their current
activity; confirm each can list online peers and activities. Have worker A
reserve a file and worker B attempt to reserve the same file; confirm B is
denied (or queued) until A releases, and that reservations auto-release when an
agent dies.

**Acceptance Scenarios**:

1. **Given** actors that have joined the mesh, **When** any actor lists presence,
   **Then** it sees each online peer and that peer's declared current activity.
2. **Given** worker A holds a reservation on `path/x`, **When** worker B requests
   a reservation on `path/x`, **Then** B's request is denied/queued until A
   releases it.
3. **Given** an agent holding reservations stops sending heartbeats, **When** it
   is detected as dead, **Then** its reservations are released and its claimed
   tasks are re-queued (no permanent lock, no stuck task).

---

### User Story 4 - Topic publish/subscribe broadcast (Priority: P3)

As an operator, I want an agent to publish to a named topic and have every
subscriber receive it, so one agent can notify many (e.g. "build finished") and
crew events can fan out without the sender knowing who is listening.

**Why this priority**: Fan-out generalizes coordination and underpins crew event
feeds, but direct messaging + presence already cover the core crew loop. An
enhancement.

**Independent Test**: Have B and C subscribe to topic `builds`; publish to
`builds` from A; confirm B and C each receive an independent copy they
acknowledge separately, and a non-subscriber D receives nothing.

**Acceptance Scenarios**:

1. **Given** B and C subscribe to `builds`, **When** A publishes to `builds`,
   **Then** B and C each get their own deliverable copy and D receives none.
2. **Given** C acknowledges its copy, **When** B fetches, **Then** B's copy is
   still pending (acks are per-recipient).
3. **Given** no subscribers, **When** A publishes, **Then** the publish succeeds,
   is recorded, and delivers to nobody (no error, no silent loss).

---

### User Story 5 - Request/reply with correlation (Priority: P3)

As an agent, I want to send a request to another agent and receive its reply
correlated back to my request, so I can ask a question (e.g. a worker asks the
reviewer for clarification) and programmatically consume the answer.

**Why this priority**: Turns one-way messaging into two-way RPC-style
coordination used by richer crew interactions, but agents can approximate it
with two directed messages. An enhancement over the P1 loop.

**Independent Test**: A sends a request to B and waits; B replies referencing the
correlation id; A's wait resolves with the matched reply; an unanswered request
times out with a clear timeout result.

**Acceptance Scenarios**:

1. **Given** A sends a request to B and awaits, **When** B replies with the
   correlation id, **Then** A's await resolves with B's reply and the request is
   marked answered.
2. **Given** a request with a deadline, **When** no reply arrives in time,
   **Then** A's await returns a timeout result (not a lost request), and a late
   reply is still recorded against the request.

---

### User Story 6 - Multi-user isolation and authentication (Priority: P4)

As an operator in a shared deployment, I want each user's or team's agents and
crews in their own isolated, authenticated space, so one user's agents can
neither see nor message another's unless explicitly allowed.

**Why this priority**: The "next: multi-user" requirement. Because tenancy and
identity are designed into every entity from P1, this story turns on enforcement
and credentials rather than restructuring data. Last because the agents-first
and crew stories must be proven first, but explicitly in scope — not a someday.

**Independent Test**: Create two tenants with distinct credentials. An actor in
tenant 1 attempts to message, subscribe as, read the inbox of, or join a crew in
tenant 2 and is denied. Within tenant 1, P1–P5 behaviors are unchanged. Requests
with missing/invalid credentials are rejected.

**Acceptance Scenarios**:

1. **Given** actors/crews in tenant 1 and tenant 2, **When** a tenant-1 actor
   addresses a tenant-2 actor, topic, or crew, **Then** it is denied and no data
   crosses the boundary.
2. **Given** an invalid or missing credential, **When** it hits any operation,
   **Then** it is rejected with an authentication error and no side effect.
3. **Given** single-user/local mode, **When** enforcement is disabled, **Then**
   P1–P5 behaviors are unchanged (multi-user is additive, not breaking).

---

### Edge Cases

**Crew/orchestration**

- **Cyclic or unsatisfiable task graph**: The planner's graph is validated; a
  cycle or a dependency on a nonexistent task is rejected before execution, with
  a clear error, not run into a deadlock.
- **Worker crashes mid-task**: A task whose worker dies (missed heartbeats) is
  detected, its reservations released, and the task re-queued (bounded retries),
  not left claimed forever.
- **Review loop never converges**: Repeated NEEDS_WORK/MAJOR_RETHINK stops at the
  configured iteration cap; the task is marked stuck/needs-human and the run
  reports it rather than looping forever.
- **Wave with all remaining tasks blocked**: If no task is ready and none are
  running (e.g. a task permanently failed its deps), the run halts and reports
  the blocked set rather than spinning.
- **Spawned agent fails to start or join**: A crew member that cannot be spawned
  or never joins the mesh within a timeout is reported; the run degrades (fewer
  workers) rather than hanging silently.
- **Human steering / cancellation**: An operator can pause, cancel, or inject
  guidance into a running crew; cancellation stops spawning new work and brings
  in-flight agents to a safe stop (claims released).
- **Concurrency limit reached**: Ready tasks beyond the limit queue and start as
  worker slots free up; the limit is never exceeded.

**Messaging/coordination**

- **Unknown recipient**: A direct send to a nonexistent actor returns a clear
  validation error; it is not silently accepted and lost.
- **Duplicate delivery**: A consumer that fetches, crashes before acking, and
  refetches sees the message again (at-least-once); clients dedupe by message id.
- **Oversized/malformed payload**: Rejected at send with a specific error code,
  never partially stored.
- **Double-ack / acking another actor's copy**: Double-ack is idempotent; acking
  a copy that isn't yours is denied.
- **Undrained inbox**: Grows until the retention limit, then oldest-beyond-policy
  messages age out with a record (not silent drop).
- **Reservation held by a dead agent**: Auto-released on death detection; no
  permanent lock.
- **Long-poll/stream disconnect**: Loses no messages; consumer resumes from its
  last acknowledged position.

## Requirements *(mandatory)*

### Functional Requirements

**Identity & addressing**

- **FR-001**: System MUST allow registering an actor (agent or human) that
  receives a stable, unique actor id usable as a message address.
- **FR-002**: System MUST scope every actor, message, subscription, topic, and
  crew to a tenant, with a default tenant used in single-user mode.
- **FR-003**: System MUST support two addressing modes for a message: direct (to
  an actor id) and topic (published to a named topic).

**Sending, delivery & acknowledgement**

- **FR-004**: System MUST accept a message with sender, destination (actor id or
  topic), typed body, optional headers/metadata, and optional idempotency key,
  and return a durable, globally unique message id.
- **FR-005**: System MUST persist every accepted message durably before
  acknowledging the send to the caller.
- **FR-006**: System MUST deliver each direct message to the addressed actor's
  inbox and each topic message to every actor subscribed at publish time, as an
  independent per-recipient deliverable.
- **FR-007**: System MUST provide at-least-once delivery: a message stays
  deliverable until acknowledged, surviving recipient downtime and connection
  drops.
- **FR-008**: System MUST deduplicate sends sharing an idempotency key within a
  tenant so a retried send creates at most one message.
- **FR-009**: System MUST reject a direct send to an unknown actor and a send
  failing body/size validation, with a specific error code and no partial
  persistence.
- **FR-010**: System MUST let an actor fetch pending messages via immediate poll
  and via blocking **long-poll** (a request that returns promptly when a message
  arrives or after a server-side timeout); the long-poll MUST be expressible as a
  single MCP tool call for transport parity.
- **FR-011**: System MUST let an actor acknowledge a message by id (idempotent,
  recorded per recipient), after which it is no longer returned to that actor.
- **FR-012**: System MUST prevent an actor from acknowledging or reading another
  actor's deliverable copy.

**Topics & request/reply**

- **FR-013**: System MUST let an actor subscribe to / unsubscribe from a named
  topic and list its subscriptions; a publish to a topic with no subscribers MUST
  succeed and be retained (no silent loss).
- **FR-014**: System MUST support marking a message as a request with a
  correlation id, let the recipient reply referencing that id, and let the
  requester await a correlated reply with a server-evaluated deadline, returning
  the matched reply or a distinct timeout result; a late reply MUST still be
  recorded.

**Crew: roles & spawning**

- **FR-015**: System MUST let an operator start a crew run from a project brief
  (PRD/goal text and a target repo/working context), returning a durable crew-run
  id.
- **FR-016**: System MUST support at least the roles **planner**, **worker**, and
  **reviewer**, each spawned as a real bb agent via a spawner adapter that
  launches it through the **bb CLI** (capturing the resulting bb thread id for
  observability), each registered as an actor on the bus for the duration of the
  run. The spawner MUST be an interface so the launch mechanism can change
  without touching orchestration logic.
- **FR-017**: System MUST allow per-role configuration — model, concurrency limit
  (max simultaneous workers), and review-iteration cap — with documented defaults
  when unset.
- **FR-018**: System MUST detect a spawned crew member that fails to start/join
  within a timeout and report it, degrading the run rather than hanging.

**Crew: planning, execution & review**

- **FR-019**: System MUST have the planner produce a persisted task graph —
  tasks with ids, descriptions, and explicit dependencies — and MUST validate the
  graph (reject cycles and dangling dependencies) before execution.
- **FR-020**: System MUST execute tasks in dependency-ordered waves: a task
  becomes ready only when all its dependencies are complete, and ready tasks run
  concurrently up to the configured concurrency limit.
- **FR-021**: System MUST let a worker claim a ready task atomically (no two
  workers run the same task) and report its outcome (completed / failed).
- **FR-022**: System MUST run a reviewer on completed work that returns exactly
  one of **SHIP**, **NEEDS_WORK**, or **MAJOR_RETHINK**; NEEDS_WORK/MAJOR_RETHINK
  return the task for rework with feedback, and the work↔review loop repeats until
  SHIP or the review-iteration cap, after which the task is marked needs-human.
- **FR-023**: System MUST support an autonomous mode that runs waves consecutively
  until all tasks are terminal, and a single-wave mode; in both it MUST produce a
  run summary (shipped, stuck/needs-human, reviews performed).
- **FR-024**: System MUST let an operator observe a crew run's live state (task
  graph with per-task status, active workers, review decisions) and MUST let an
  operator pause, cancel, or inject guidance; pause stops dispatching new
  waves/workers while in-flight tasks continue, and resume continues dispatch;
  cancellation stops new work and brings in-flight agents to a safe stop with
  claims released.
- **FR-025**: System MUST detect a crew member that stops heartbeating and make
  its in-flight work safe: release its file reservations and re-queue its claimed
  task (bounded retries); a task failing its dependencies permanently halts its
  dependents and is reported, never silently spun.

**Crew coordination: presence & reservations**

- **FR-026**: System MUST maintain a presence/mesh: an actor can join/leave and
  declare its current activity, and any actor can list online peers and their
  activities; liveness is tracked via heartbeat.
- **FR-027**: System MUST provide file (path) reservations: an actor can reserve
  and release a path; a conflicting reservation is denied or queued until
  release; reservations held by a dead actor are auto-released. By default crew
  workers share one checkout and rely on reservations to avoid concurrent edits;
  the system MUST support an opt-in per-run mode that gives each worker its own
  git worktree instead.

**Transports (HTTP + MCP parity)**

- **FR-028**: System MUST expose all operations above (messaging, topics,
  request/reply, crew, presence, reservations) over an HTTP/JSON API described by
  a versioned OpenAPI contract.
- **FR-029**: System MUST expose the same operations as MCP tools with behavior
  identical to the HTTP API (transport parity), so a bb agent can message,
  subscribe, run/observe crews, claim tasks, and reserve files natively.
- **FR-030**: System MUST return structured responses with machine-readable error
  codes on every operation; no opaque failures.

**Authentication & multi-user**

- **FR-031**: System MUST authenticate every non-local request and associate it
  with an actor and tenant; missing/invalid credentials MUST be rejected before
  any side effect.
- **FR-032**: System MUST enforce tenant isolation on every read and write
  (messages, topics, crews, presence, reservations) so no actor observes or
  addresses entities outside its tenant absent an explicit cross-tenant grant.
- **FR-033**: System MUST provide a single-user/local mode with relaxed
  enforcement but identical semantics, so enabling multi-user is additive, not a
  breaking reconfiguration.

**Observability & retention**

- **FR-034**: System MUST assign each message a correlation id and log its
  lifecycle (accepted → matched → delivered → acknowledged), and MUST log a crew
  run's lifecycle (plan → each wave → each review decision → done/stopped) so a
  message and a crew run can each be traced end to end.
- **FR-035**: System MUST retain messages, delivery state, and crew-run records
  per a defined retention policy and, when aging out beyond policy, MUST record
  the fact rather than dropping silently.

### Key Entities *(include if feature involves data)*

- **Tenant**: Isolation boundary owning actors, topics, messages, and crews. A
  default tenant exists for single-user mode.
- **Actor**: An addressable participant (agent or human) with a stable id,
  display name, tenant, optional role (when part of a crew), and credentials.
  Unit of addressing and inbox ownership.
- **Message**: Immutable record — unique id, correlation id, sender, destination
  (actor id or topic), type (message | request | reply | event), typed body,
  metadata, optional idempotency key, timestamps.
- **Delivery (inbox entry)**: Per-recipient copy linking a message to a recipient
  with state (pending | acknowledged | aged-out) and timestamps. What fetch
  returns and ack mutates.
- **Topic / Subscription**: A named channel within a tenant; a subscription links
  an actor to a topic, used to compute recipients at publish time.
- **Crew Run**: A single orchestrated effort — id, tenant, originating brief,
  target working context, config (per-role model, concurrency, iteration caps),
  state (planning | executing | reviewing | done | stopped), and summary.
- **Crew Member**: An actor spawned for a crew run with a role (planner | worker
  | reviewer), liveness/heartbeat state, and current activity.
- **Task**: A unit of work in a crew run — id, description, dependencies (other
  task ids), state (blocked | ready | claimed | in-progress | completed | failed
  | needs-human), claiming worker, and review history.
- **Task Graph (Plan)**: The planner's validated DAG of tasks for a crew run.
- **Review**: A reviewer's evaluation of a task attempt — decision (SHIP |
  NEEDS_WORK | MAJOR_RETHINK), feedback, iteration number, timestamp.
- **Presence**: An actor's online/liveness record with declared current activity
  and last-heartbeat time.
- **Reservation**: A hold by an actor on a path, with state and timestamps,
  preventing conflicting concurrent edits.
- **Credential**: An authentication token bound to an actor and tenant.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: An operator can turn a project brief into completed, reviewed work
  via a spawned crew with zero manual message relaying — demonstrated end to end
  over both the HTTP API and the MCP tool.
- **SC-002**: For a task graph with K independent ready tasks and concurrency N,
  up to min(K, N) workers run simultaneously, and no task starts before all its
  dependencies complete (0 dependency-order violations).
- **SC-003**: Every completed task receives at least one review decision from the
  set {SHIP, NEEDS_WORK, MAJOR_RETHINK}; a task never loops past its configured
  iteration cap (bounded, 0 infinite loops).
- **SC-004**: No two workers ever hold an overlapping file reservation at the
  same time, and 100% of reservations held by a crew member that dies are
  released and its claimed task re-queued.
- **SC-005**: Two agents can complete a full send → receive → acknowledge
  round-trip; no acknowledged message is redelivered and 0% of sent messages are
  silently lost across a recipient being offline for the retention window.
- **SC-006**: A topic publish with N subscribers yields exactly N independent
  acknowledgeable copies; a request/reply returns the correlated reply before the
  deadline in 100% of replied cases and a distinct timeout otherwise.
- **SC-007**: Across two tenants, 0 operations read or address another tenant's
  actors, topics, messages, or crews; 100% of unauthenticated requests are
  rejected before side effects.
- **SC-008**: Every agent-visible operation over HTTP is available over MCP with
  identical observable behavior (shared contract suite passes against both),
  including the blocking long-poll receive.
- **SC-011**: With up to ~10 concurrent agents (one crew) on a single-process
  deployment, the system sustains the P1–P3 behaviors with no dropped messages
  and no dependency-order violations, and a median direct send-to-available-
  recipient delivery completes in under 1 second.
- **SC-009**: For any message id and any crew-run id, an operator can reconstruct
  the full lifecycle (message: accepted→matched→delivered→acked; crew:
  plan→waves→reviews→done/stopped) from logs alone.
- **SC-010**: A running crew can be cancelled and, within a bounded time, all its
  spawned agents reach a safe stop with 0 reservations and 0 claimed tasks left
  dangling.

## Assumptions

- **Crew is day-one.** US1 (crew) and US2 (bus foundation) ship together as the
  first deliverable; presence/reservations (US3) follow closely to make parallel
  work safe at scale.
- **Spawning is via the bb CLI.** Crew members are launched as real bb agents
  through a spawner adapter whose v1 implementation shells out to the bb CLI and
  records each member's bb thread id; the adapter interface allows other
  mechanisms later. The host must be able to run multiple bb agents concurrently.
- **Shared workspace + reservations by default.** Crew workers share one checkout
  and rely on file reservations to avoid concurrent edits; git-worktree-per-worker
  isolation is an opt-in per-run mode, not the default (no merge step in the
  default path).
- **Blocking receive is long-poll.** The "wait for new messages" operation is a
  long-poll (blocking HTTP GET with a server timeout), chosen for simplicity and
  one-to-one MCP parity; SSE/WebSocket are out of scope for v1.
- **v1 scale target is small — up to ~10 concurrent agents** (single-developer
  fleet / one crew). The design must not preclude larger scale, but v1 optimizes
  for this and does not add an external broker or horizontal scale to reach it.
- **Planner/reviewer quality is bounded by the underlying model**; the spec
  guarantees the orchestration mechanics (graph validity, wave ordering, review
  loop, convergence/caps), not that a plan is optimal.
- **Start-simple persistence** (embedded SQLite or equivalent) is acceptable for
  v1 behind a storage interface; external brokers and horizontal scale are out of
  scope for v1 but must not be designed out.
- **Single service process** for v1; clustering/HA out of scope for v1.
- **Single-user/local mode is the default**; multi-user enforcement is opt-in on
  the same data model.
- **Message bodies are JSON-serializable** and below a configured size limit;
  large binary payloads are out of scope (send a reference instead).
- **Humans participate as actors** (watch/steer a crew, read/ack messages); a
  rich human chat UI is a later feature.
- **Per-recipient inbox ordering** is best-effort by server receive time; a total
  global order across the whole bus is not required for v1.
