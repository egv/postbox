# Feature Specification: Postbox Sidebar Panel (bb plugin UI)

**Feature Branch**: `002-postbox-sidebar-panel`

**Created**: 2026-11-08

**Status**: Draft

**Input**: User description: "A bb plugin that gives Postbox a sidebar panel UI, rendering natively in bb (desktop, web, mobile). A 'Postbox' sidebar entry opens a screen with (1) crew runs — a list and a run-detail view showing the live task graph, crew members with links to their bb threads, and review decisions, plus pause/resume/cancel/steer controls; and (2) agent inboxes — browse messages per actor. Backed by the existing Postbox HTTP API (feature 001). A plugin server holds the base URL and, in multi mode, a bearer token as a secret setting, and proxies API calls so the frontend never holds credentials. Read-first; controls second. A client of the 001 engine; does not change it."

## Product Description

Postbox (feature 001) is a headless engine — an agent message bus and crew
orchestrator exposed over an HTTP API and MCP tools. It works, but there's
nothing to *look at*: to see what a crew is doing you query the API by hand.

This feature adds a **bb plugin** that gives Postbox a face inside bb itself. A
**"Postbox" entry in the bb sidebar** opens a panel that renders natively across
every bb client — desktop, web, and the mobile app — with no separate web server
to run or expose. From that panel an operator can:

- **Watch crews work.** See every crew run and open one to a live detail view:
  the task graph with each task's status, the crew members (planner / workers /
  reviewer) with a link straight to each member's bb thread, and the stream of
  review decisions (SHIP / NEEDS_WORK / MAJOR_RETHINK). This is the primary
  value and the reason the panel exists.
- **Steer a crew.** Pause and resume dispatch, cancel a run, or inject guidance —
  the same controls the API already exposes, now one tap away.
- **Browse agent inboxes.** Pick an actor and read the messages/deliveries in
  its inbox, to understand what agents are saying to each other.

The panel is a **client of the 001 engine** — it reads and drives the existing
HTTP API and changes nothing about the engine. A small **plugin server** holds
the Postbox base URL and, when the engine runs in multi-user mode, a bearer
token stored as a **secret setting**; it proxies the panel's calls so the
credential never reaches the browser/mobile client. The experience is
**read-first** (observing a crew is the headline), with **controls second**.

## Clarifications

### Session 2026-11-08

- Q: The panel needs to list crew runs, list actors, and read a chosen actor's inbox, but 001 only exposes get-one-run-by-id and the caller's own inbox — how to reconcile with "don't change 001"? → A: **Add additive, read-only query endpoints to the 001 engine** (list crew runs, list actors, read a given actor's inbox). They are non-breaking; 001's existing operations/behavior/tests are unchanged. The "client of 001" boundary is refined to **"additive reads only — no change to existing 001 behavior."**
- Q: How does the panel stay current (SC-002 ≤ 5s)? → A: **Periodic polling** from the plugin/panel (every few seconds). No streaming is added to the engine.
- Q: Whose inboxes can the inbox browser show? → A: **Any actor within the connection's tenant** (operator view), bounded by tenant (never cross-tenant).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Watch crew runs live from the sidebar (Priority: P1)

As an operator, I want a "Postbox" panel in the bb sidebar that lists my crew
runs and lets me open one to see its live task graph, members, and reviews, so I
can understand what my crew is doing at a glance — on my laptop or my phone —
without hand-querying an API.

**Why this priority**: This is the headline and a complete, useful product on
its own. Seeing crew progress natively in bb (including mobile) is the entire
reason to build a UI. Everything else builds on this view.

**Independent Test**: With a Postbox engine running and at least one crew run in
progress, open the Postbox sidebar entry: the run appears in a list; opening it
shows each task with its current status, the crew members with their roles, and
any review decisions, and the view updates as the run progresses. Verifiable on
desktop and on the mobile app.

**Acceptance Scenarios**:

1. **Given** the plugin is installed and the engine is reachable, **When** the
   operator opens the Postbox sidebar entry, **Then** a "Postbox" screen opens
   listing current crew runs with each run's state (planning / executing /
   reviewing / paused / done / stopped / failed).
2. **Given** a crew run exists, **When** the operator opens it, **Then** the
   detail view shows the task graph (each task's id/description, dependencies,
   and status), the crew members (role, liveness, current activity), and the
   review decisions recorded so far.
3. **Given** a crew member has an associated bb thread, **When** the operator
   taps that member, **Then** the member's bb thread opens (native bb
   navigation).
4. **Given** a run is progressing, **When** tasks change state or reviews are
   added, **Then** the open detail view reflects the change within a few seconds
   without a manual reload.
5. **Given** the operator is on the bb mobile app, **When** they open the
   Postbox panel, **Then** the list and detail views are usable on a small
   screen.

---

### User Story 2 - Steer a crew from the panel (Priority: P2)

As an operator, I want pause/resume, cancel, and "inject guidance" controls on a
crew run's detail view, so I can intervene without dropping to the CLI or API.

**Why this priority**: High-value once the read view exists, but strictly
secondary — observing is the headline, and steering is already possible via the
API/MCP. Build it on top of US1.

**Independent Test**: On a running crew's detail view, use Pause and confirm the
run shows paused and stops dispatching new work; Resume and confirm it
continues; Cancel and confirm it stops safely; submit a guidance note and
confirm it is accepted.

**Acceptance Scenarios**:

1. **Given** an executing run, **When** the operator taps Pause, **Then** the run
   shows paused and no new tasks start; **When** they tap Resume, **Then** it
   returns to executing.
2. **Given** a run, **When** the operator taps Cancel and confirms, **Then** the
   run moves to stopped and the view reflects it.
3. **Given** a run, **When** the operator submits a guidance message, **Then** it
   is accepted and acknowledged in the UI.
4. **Given** a control action fails (e.g. run already finished), **When** it is
   attempted, **Then** the panel shows a clear, specific error rather than a
   silent no-op.

---

### User Story 3 - Browse agent inboxes (Priority: P3)

As an operator, I want to pick an actor and read the messages in its inbox, so I
can see what agents are sending each other.

**Why this priority**: Useful for understanding coordination, but the crew view
already surfaces the most important signal (reviews, task state). An enhancement.

**Independent Test**: Select an actor; see its pending/recent messages with
sender, type, and body; selecting a message shows its full content.

**Acceptance Scenarios**:

1. **Given** actors exist, **When** the operator opens the inbox view and picks
   an actor, **Then** that actor's messages are listed with sender, type, and a
   body preview, newest-first.
2. **Given** an actor with an empty inbox, **When** it is selected, **Then** an
   explicit empty state is shown (not a blank screen).

---

### User Story 4 - Configure the connection securely (Priority: P2)

As an operator, I want to point the panel at my Postbox engine and, for a
multi-user deployment, supply a credential that stays server-side, so the panel
works against my engine without exposing a token to the client.

**Why this priority**: Required to use the panel against anything other than a
default local engine, and to use it safely in multi-user mode. Secondary to the
read view (which works out-of-the-box against a default local engine).

**Independent Test**: Set a non-default base URL in plugin settings and confirm
the panel reads from it. In multi mode, set the bearer token as a secret
setting; confirm the panel works and that the token is never present in client
traffic or the client bundle.

**Acceptance Scenarios**:

1. **Given** default settings, **When** the panel loads, **Then** it targets the
   default local engine without any configuration.
2. **Given** a custom base URL is configured, **When** the panel loads, **Then**
   it reads from that engine.
3. **Given** a multi-user engine and a configured secret credential, **When** the
   panel calls the engine, **Then** requests are authenticated by the
   server-side proxy and the credential never reaches the client.
4. **Given** no/invalid credential against a multi-user engine, **When** the
   panel loads, **Then** it shows a clear "not connected / unauthorized" state,
   not a crash.

---

### Edge Cases

- **Engine unreachable**: the panel shows a clear "can't reach Postbox" state
  with a retry affordance, never a blank or spinning-forever screen.
- **Empty states**: no crew runs, a run with no tasks yet (planner still
  working), an actor with an empty inbox — each has an explicit empty state.
- **Loading & stale data**: initial load and refreshes show a loading indicator;
  a failed refresh keeps the last good data visible with an error notice.
- **Large runs / inboxes**: long task lists and large inboxes remain navigable
  (paging or virtualized list), not an unbounded render.
- **Terminal runs**: a done/stopped/failed run is viewable read-only; control
  actions that no longer apply are disabled or clearly rejected.
- **Member without a bb thread**: a member still spawning (no thread id yet)
  shows without a broken link.
- **Permission/tenant boundary**: the panel only shows runs/actors the
  configured connection is entitled to (its tenant); it never surfaces another
  tenant's data.

## Requirements *(mandatory)*

### Functional Requirements

**Sidebar & navigation**

- **FR-001**: The plugin MUST add a "Postbox" entry to the bb sidebar that opens
  the Postbox panel/screen.
- **FR-002**: The panel MUST render and be usable across bb's clients — desktop,
  web, and mobile.

**Crew runs (read)**

- **FR-003**: The panel MUST list crew runs with each run's state and a summary
  (e.g. task counts), most-relevant first.
- **FR-004**: The panel MUST provide a run-detail view showing the task graph
  (each task's id/description, dependencies, and status), the crew members (role,
  liveness/state, current activity), and the review decisions for the run.
- **FR-005**: The panel MUST let the operator open a crew member's bb thread via
  native bb navigation when the member has an associated thread.
- **FR-006**: The open run-detail and run-list views MUST reflect state changes
  (task status, new reviews, run state) within a few seconds without a manual
  reload, via **periodic polling** of the engine (no streaming added to the
  engine).

**Crew controls**

- **FR-007**: From a run-detail view the operator MUST be able to pause, resume,
  cancel, and inject guidance into a run, with cancel requiring confirmation.
- **FR-008**: Control actions that cannot apply to the run's current state MUST
  be disabled or rejected with a clear, specific message (no silent no-op).

**Inboxes**

- **FR-009**: The panel MUST let the operator select **any actor within the
  connection's tenant** and view that actor's messages (sender, type, body
  preview, newest-first), with a full-body view for a selected message.

**Engine read endpoints (additive to 001)**

- **FR-009a**: The 001 engine MUST gain additive, read-only query endpoints the
  panel depends on — at minimum: list crew runs (for the tenant), list actors
  (for the tenant), and read a given actor's inbox — without changing any
  existing 001 operation, response, or behavior.

**Connection & security**

- **FR-010**: The plugin MUST target a default local engine with no
  configuration, and MUST allow configuring a custom engine base URL.
- **FR-011**: For a multi-user engine, the plugin MUST store the engine
  credential as a secret setting and MUST proxy engine calls through its server
  so the credential is never delivered to the client (browser/mobile).
- **FR-012**: The panel MUST only present data the configured connection is
  entitled to (its tenant), never another tenant's runs, actors, or messages.

**States & resilience**

- **FR-013**: Every view MUST have explicit loading, empty, and error states; an
  unreachable or unauthorized engine MUST produce a clear status with a retry
  path, never a blank or infinitely-spinning screen.
- **FR-014**: Large task graphs and inboxes MUST remain navigable without
  rendering unbounded content (paging or equivalent).

**Boundaries**

- **FR-015**: The feature MUST be a client of the 001 engine, extending it with
  **additive read-only endpoints only** (FR-009a); it MUST NOT change any
  existing 001 operation, response shape, data, or behavior.

### Key Entities *(include if feature involves data)*

The panel does not own domain data; it renders **views** over feature 001's
entities (Crew Run, Crew Member, Task, Review, Actor, Message/Delivery) fetched
from the engine. Its own persisted state is limited to:

- **Plugin Settings**: the engine base URL and, when multi-user, a secret engine
  credential (held server-side only).
- **Panel view-models**: transient, read-only projections of engine responses
  for display (run list item, run detail, inbox item) — not persisted.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: From the bb sidebar, an operator can reach a specific crew run's
  live status (task graph + reviews) in no more than two taps/clicks.
- **SC-002**: The run-detail view reflects a task state change or a new review
  within 5 seconds of it occurring in the engine, without a manual reload.
- **SC-003**: The panel is fully usable on the bb mobile app for the P1 read
  flows (list a run, open it, read its task graph/members/reviews).
- **SC-004**: An operator can pause, resume, cancel, or steer a run entirely from
  the panel, and the run's new state is visible in the panel within 5 seconds.
- **SC-005**: In multi-user mode, the engine credential never appears in client
  traffic or the client bundle (0 occurrences), verified by inspection.
- **SC-006**: Every view reaches a definite state — content, explicit empty, or
  explicit error — with no blank or indefinitely-spinning screen in any tested
  scenario (engine up, down, unauthorized, empty).
- **SC-007**: Against a default local engine, the panel works with zero
  configuration on first install.
- **SC-008**: The feature changes none of feature 001's existing behavior — the
  existing 001 test suite remains green — and any 001 additions are strictly new
  read-only endpoints covered by their own tests.

## Assumptions

- **Client of 001, plus additive reads.** The engine (feature 001) provides the
  data and actions over its HTTP API; this feature adds only new read-only query
  endpoints to it (FR-009a) and changes no existing behavior. A running engine is
  a prerequisite.
- **bb plugin UI surfaces exist.** bb's plugin system can contribute a sidebar
  entry and a rendered panel/screen across desktop, web, and mobile; the exact
  surfaces are chosen at plan time against the installed SDK.
- **Observe + control, not author.** v1 observes and steers *existing* crews and
  reads inboxes. Starting a new crew run, sending arbitrary messages, or managing
  topics/subscriptions from the UI is out of scope for v1 (agents and the CLI/MCP
  do that); it may be a later feature.
- **Live updates are near-real-time via polling.** "Reflects within a few
  seconds" is met by periodic polling of the engine; no streaming is added to
  the engine, and sub-second latency is not required.
- **Default local engine.** With no configuration the panel targets the engine's
  default local address; configuration is only needed for a non-default or
  multi-user engine.
- **Single operator per connection.** The panel presents the runs/actors visible
  to the one configured connection (its tenant); cross-tenant administration is
  out of scope for v1.
- **No new persistent store.** The plugin persists only its settings; all other
  displayed data is fetched live from the engine.
