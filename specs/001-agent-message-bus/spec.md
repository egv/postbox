# Feature Specification: Postbox — Agent-to-Agent Message Bus for bb

**Feature Branch**: `001-agent-message-bus`

**Created**: 2026-11-06

**Status**: Draft

**Input**: User description: "Make something like pi-messages for bb. First it should work for my agents, next it should provide multi-user support. Core: an agent-to-agent message bus. Transport: HTTP API + MCP tool. Stack: TypeScript/Node."

## Product Description

Postbox is a message bus that lets autonomous agents talk to each other — and to
the humans working with them — without routing everything through a single
operator by hand. Today, getting two bb agents to coordinate means an awkward
chain of a person relaying text between threads, or brittle one-off `bb thread
tell` calls with no delivery guarantees, no history, and no way for an agent to
ask a question and reliably get the answer back.

Postbox replaces that with a small always-on service that gives every agent a
stable address and a mailbox. An agent sends a message — directly to another
agent, or published to a topic that interested agents subscribe to — and
Postbox stores it, matches it to recipients, delivers it at-least-once, and
tracks acknowledgement. Agents reach it two ways over the exact same operations:
a plain HTTP/JSON API (for scripts, services, and non-bb clients) and a native
MCP tool (so any bb agent can send and receive messages as a first-class
capability, with no shell glue).

It is built **agents-first**: every operation is non-interactive, idempotent
where possible, and explicit about errors, so an unattended agent can rely on
it. It is built **multi-user-ready**: identity and tenancy are modeled from the
first line of code, so the same system that serves one developer's fleet of
agents today cleanly isolates many users' and teams' agents tomorrow — without a
rewrite.

The name reflects the mental model: each actor has a postbox (an inbox they read
and acknowledge), and messages travel either as direct letters or as broadcasts
to a subscribed topic.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Direct agent-to-agent messaging with acknowledgement (Priority: P1)

As an operator running several bb agents, I want one agent to send a message
directly to another agent and know it was received, so my agents can hand off
work and coordinate without me relaying text by hand.

**Why this priority**: This is the irreducible core of "works for my agents" and
the minimum viable product. A sender, a recipient, reliable delivery, and
acknowledgement is a complete, useful system on its own — everything else
(topics, request/reply, multi-user) builds on this primitive. If only this ships,
the user's immediate problem is solved.

**Independent Test**: Register two actors. From actor A, send a direct message to
actor B via the HTTP API and via the MCP tool. From actor B, fetch unacknowledged
messages, confirm both arrive with correct sender/body/id, acknowledge them, and
confirm a subsequent fetch returns nothing. Delivers value: verified one-way
coordination between two agents.

**Acceptance Scenarios**:

1. **Given** two registered actors A and B, **When** A sends a direct message to
   B, **Then** the send returns a durable message id and B's inbox contains
   exactly that message with A as sender.
2. **Given** a message delivered to B's inbox, **When** B acknowledges it by id,
   **Then** it no longer appears in B's unacknowledged fetch and its state is
   recorded as acknowledged.
3. **Given** B is not currently polling, **When** A sends a message, **Then** the
   message is retained and is delivered the next time B fetches (no message is
   lost because the recipient was offline).
4. **Given** the same logical send is retried with the same idempotency key,
   **When** A sends twice, **Then** only one message is created.
5. **Given** A sends via the MCP tool and C sends the equivalent via the HTTP
   API, **When** B fetches, **Then** both are indistinguishable in B's inbox
   (transport parity).

---

### User Story 2 - Topic publish/subscribe broadcast (Priority: P2)

As an operator, I want an agent to publish a message to a named topic and have
every agent subscribed to that topic receive it, so one agent can notify many
(e.g. "build finished", "config changed") without knowing who is listening.

**Why this priority**: Fan-out is the next most valuable pattern after direct
messaging and unlocks coordination among three or more agents. It depends on the
P1 delivery/ack machinery but adds subscription matching. Valuable but not
required for the two-agent MVP.

**Independent Test**: Have actors B and C subscribe to topic `builds`. Publish a
message to `builds` from A. Confirm both B and C receive an independent copy they
can each acknowledge separately, and that a non-subscriber D receives nothing.

**Acceptance Scenarios**:

1. **Given** B and C subscribe to topic `builds`, **When** A publishes to
   `builds`, **Then** B and C each receive their own deliverable copy and D
   (not subscribed) receives none.
2. **Given** C acknowledges its copy, **When** B fetches, **Then** B's copy is
   still pending (acks are per-recipient, not per-message-globally).
3. **Given** no actor is subscribed to a topic, **When** A publishes to it,
   **Then** the publish succeeds and is recorded, and delivers to nobody
   (no error, no silent data loss — the event is retained per retention policy).

---

### User Story 3 - Request/reply with correlation (Priority: P3)

As an agent, I want to send a request to another agent and receive its reply
correlated back to my original request, so I can ask a question and
programmatically consume the answer.

**Why this priority**: Turns one-way messaging into two-way RPC-style
coordination, which is powerful but strictly builds on P1. Agents can approximate
it manually with two direct messages, so it is an enhancement, not the MVP.

**Independent Test**: A sends a request to B and waits. B fetches the request,
produces a reply referencing the request's correlation id, and sends it. A's wait
resolves with B's reply matched to the original request id; an unanswered request
eventually times out with a clear timeout result.

**Acceptance Scenarios**:

1. **Given** A sends a request to B and awaits, **When** B replies referencing
   the correlation id, **Then** A's await resolves with B's reply and the
   request is marked answered.
2. **Given** A sends a request with a deadline, **When** no reply arrives before
   the deadline, **Then** A's await returns a timeout result (not an error that
   loses the request), and a late reply is still recorded against the request.

---

### User Story 4 - Multi-user isolation and authentication (Priority: P4)

As an operator in a shared deployment, I want each user's (or team's) agents to
live in their own isolated space with authenticated access, so one user's agents
can neither see nor message another user's agents unless explicitly allowed.

**Why this priority**: This is the "next: multi-user support" requirement.
Because tenancy and identity fields are designed into every entity from P1, this
story turns on enforcement and credentials rather than restructuring data. It is
last because the agents-first stories must be proven first, but it is explicitly
in scope for this feature, not a someday.

**Independent Test**: Create two tenants with distinct credentials. An actor in
tenant 1 attempts to send to, subscribe as, or read the inbox of an actor in
tenant 2 and is denied. Within tenant 1, authenticated actors operate exactly as
in stories P1–P3. Requests with missing or invalid credentials are rejected.

**Acceptance Scenarios**:

1. **Given** actors in tenant 1 and tenant 2, **When** a tenant-1 actor addresses
   a tenant-2 actor or topic, **Then** the operation is denied and no data
   crosses the tenant boundary.
2. **Given** a request with an invalid or missing credential, **When** it hits
   any operation, **Then** it is rejected with an authentication error and no
   side effect occurs.
3. **Given** single-user/local mode, **When** no multi-user enforcement is
   enabled, **Then** the P1–P3 behaviors are unchanged (multi-user is additive,
   not a breaking reconfiguration).

---

### Edge Cases

- **Unknown recipient**: Sending a direct message to an actor id that does not
  exist returns a clear validation error; it is not silently accepted and lost.
- **Duplicate delivery**: A consumer that fetches, crashes before acking, and
  refetches sees the message again (at-least-once); clients dedupe by message id.
- **Oversized / malformed payload**: Messages exceeding the size limit or
  failing schema validation are rejected at send time with a specific error
  code, never partially stored.
- **Acknowledging twice / acking another actor's copy**: Double-ack is
  idempotent; acking a copy that isn't yours is denied.
- **Slow / absent consumer backpressure**: An inbox that is never drained grows
  until the retention limit, at which point oldest-beyond-policy messages are
  aged out and this is recorded (not silently dropped without trace).
- **Topic name collisions / normalization**: Topic naming rules (allowed
  characters, case sensitivity) are defined so `Builds` and `builds` behave
  predictably.
- **Long-poll/stream disconnect**: A dropped long-poll or stream connection loses
  no messages; the consumer resumes from its last acknowledged position.
- **Clock skew on deadlines**: Request deadlines are evaluated server-side so a
  client with a wrong clock cannot corrupt timeout behavior.

## Requirements *(mandatory)*

### Functional Requirements

**Identity & addressing**

- **FR-001**: System MUST allow registering an actor (agent or human) that
  receives a stable, unique actor id usable as a message address.
- **FR-002**: System MUST scope every actor, message, subscription, and topic to
  a tenant, with a default tenant used in single-user mode.
- **FR-003**: System MUST support two addressing modes for a message: direct
  (to a specific actor id) and topic (published to a named topic).

**Sending & delivery**

- **FR-004**: System MUST accept a message with a sender, a destination (actor id
  or topic), a typed body, optional headers/metadata, and an optional idempotency
  key, and return a durable, globally unique message id.
- **FR-005**: System MUST persist every accepted message durably before
  acknowledging the send to the caller.
- **FR-006**: System MUST deliver each direct message to the addressed actor's
  inbox, and each topic message to the inbox of every actor subscribed to that
  topic at publish time, as an independent per-recipient deliverable.
- **FR-007**: System MUST provide at-least-once delivery: a message remains
  deliverable until the recipient acknowledges it, surviving recipient downtime
  and connection drops.
- **FR-008**: System MUST deduplicate sends that share an idempotency key within
  a tenant so a retried send creates at most one message.
- **FR-009**: System MUST reject a direct send to an unknown actor and a send
  that fails body/size validation, with a specific machine-readable error code
  and no partial persistence.

**Receiving & acknowledgement**

- **FR-010**: System MUST let an actor fetch its pending (unacknowledged)
  messages, supporting both an immediate poll and a blocking long-poll/stream
  that returns promptly when a message arrives.
- **FR-011**: System MUST let an actor acknowledge a message by id, after which
  that message is no longer returned to that actor; acknowledgement MUST be
  idempotent and recorded per recipient.
- **FR-012**: System MUST prevent an actor from acknowledging or reading another
  actor's deliverable copy.

**Subscriptions (topics)**

- **FR-013**: System MUST let an actor subscribe to and unsubscribe from a named
  topic, and MUST let a client list the topics an actor is subscribed to.
- **FR-014**: System MUST record a publish to a topic with no subscribers without
  error and retain it per the retention policy (no silent loss).

**Request/reply**

- **FR-015**: System MUST support marking a message as a request that expects a
  reply, carrying a correlation id, and MUST let the recipient send a reply that
  references that correlation id.
- **FR-016**: System MUST let a requester await a correlated reply with a
  server-evaluated deadline, returning the matched reply if one arrives in time
  and a distinct timeout result otherwise; a late reply MUST still be recorded
  against the request.

**Transports (HTTP + MCP parity)**

- **FR-017**: System MUST expose all of the above operations over an HTTP/JSON
  API described by a versioned OpenAPI contract.
- **FR-018**: System MUST expose the same operations as MCP tools whose behavior
  is identical to the HTTP API (transport parity), so a bb agent can send,
  receive, subscribe, acknowledge, and request/reply natively.
- **FR-019**: System MUST return structured responses with machine-readable error
  codes on every operation; it MUST NOT return opaque failures.

**Authentication & multi-user**

- **FR-020**: System MUST authenticate every non-local request and associate it
  with an actor and tenant; requests with missing or invalid credentials MUST be
  rejected before any side effect.
- **FR-021**: System MUST enforce tenant isolation on every read and write so no
  actor can observe or address entities outside its tenant unless an explicit
  cross-tenant grant exists.
- **FR-022**: System MUST provide a single-user/local mode in which enforcement
  is relaxed while preserving identical message semantics, so enabling multi-user
  is additive and not a breaking reconfiguration.

**Observability & retention**

- **FR-023**: System MUST assign each message a correlation id and log its
  lifecycle (accepted → matched → delivered → acknowledged) so a single message
  can be traced end to end.
- **FR-024**: System MUST retain messages and delivery state per a defined
  retention policy and, when aging out messages beyond that policy, MUST record
  the fact rather than dropping silently.

### Key Entities *(include if feature involves data)*

- **Tenant**: An isolation boundary owning actors, topics, and messages. A
  default tenant exists for single-user mode.
- **Actor**: An addressable participant (agent or human) with a stable id, a
  display name, a tenant, and associated credentials. The unit of addressing and
  of inbox ownership.
- **Message**: An immutable record with a unique id, correlation id, sender
  actor, destination (actor id or topic), type (message | request | reply |
  event), typed body, metadata/headers, optional idempotency key, and timestamps.
- **Delivery (inbox entry)**: A per-recipient copy linking a message to a
  recipient actor with a state (pending | acknowledged | aged-out) and
  timestamps. This is what fetch returns and what ack mutates.
- **Topic**: A named channel within a tenant that actors subscribe to for
  fan-out delivery.
- **Subscription**: A link between an actor and a topic, with timestamps, used to
  compute recipients at publish time.
- **Credential**: An authentication token bound to an actor and tenant, used to
  authenticate and attribute requests.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: Two agents can complete a full send → receive → acknowledge
  round-trip with zero human relaying, demonstrated end-to-end over both the HTTP
  API and the MCP tool.
- **SC-002**: No acknowledged-before message is ever delivered again, and no sent
  message is lost across a recipient being offline for the duration of the
  retention window (measured: 100% of sent messages are either delivered+acked or
  explicitly aged-out with a record; 0% silently lost).
- **SC-003**: A message published to a topic with N subscribers results in exactly
  N independent deliverable copies, each independently acknowledgeable.
- **SC-004**: A request/reply round-trip returns the correlated reply to the
  original requester in 100% of cases where a reply is sent before the deadline,
  and returns a distinct timeout result (never a lost request) otherwise.
- **SC-005**: Across two tenants, 0 operations succeed in reading or addressing
  another tenant's actors, topics, or messages; 100% of unauthenticated requests
  are rejected before side effects.
- **SC-006**: Every agent-visible operation available over HTTP is available over
  MCP with identical observable behavior (verified by a shared contract test
  suite run against both transports).
- **SC-007**: For any single message id, an operator can reconstruct its full
  lifecycle (accepted, matched recipients, deliveries, acks) from logs alone.
- **SC-008**: A median direct send-to-available-recipient delivery completes in
  under 1 second on a local deployment under light load.

## Assumptions

- Agents are the primary clients; humans participate as actors but a rich human
  chat UI is out of scope for this feature (a minimal read/ack path is enough for
  humans to act as actors). A dedicated UI can be a later feature.
- Start-simple persistence (embedded SQLite or equivalent) is acceptable for v1
  behind a storage interface; horizontal scaling and external brokers are out of
  scope for v1 but must not be designed out.
- The deployment is a single service process for v1; clustering/HA is out of
  scope for v1.
- Single-user/local mode is the default run mode; multi-user enforcement is an
  opt-in configuration layered on the same data model.
- Message bodies are JSON-serializable and below a configured size limit; large
  binary payloads are out of scope (send a reference instead).
- bb agents can reach the service over localhost or a configured URL, and the MCP
  server can be registered as a bb/Claude MCP tool.
- Time-ordering within a single recipient's inbox is best-effort by server
  receive time; a total global order across the whole bus is not required for v1.
