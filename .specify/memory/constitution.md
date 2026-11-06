# Postbox Constitution

Postbox is an agent-to-agent message bus **and crew orchestrator** for bb: a
small service that lets autonomous agents (and the humans working alongside
them) exchange structured messages — direct sends, topic broadcasts, requests,
and replies — through a single HTTP API and a native MCP tool, and that spawns
and coordinates **crews**: fleets of bb agents in distinct roles
(planner, worker, reviewer) working a project together. It is built
agents-first, with multi-user support as a first-class, designed-for evolution
rather than a retrofit.

## Core Principles

### I. Contract-First, Transport-Dual
Every capability is defined by an explicit, versioned contract (OpenAPI for the
HTTP API; a JSON Schema for each MCP tool) before it is implemented. The HTTP
API is the source of truth; the MCP tool is a thin adapter over the same
operations and MUST never expose behavior the HTTP API does not. A change to
agent-visible behavior is a contract change first and a code change second.
Breaking contract changes require a version bump.

### II. Agents-First, Multi-User-Ready
The primary client is an autonomous agent, so every operation MUST be usable
non-interactively: idempotent where it can be, explicit about errors, and free
of hidden human-in-the-loop steps. At the same time, every entity that can
belong to an actor (message, subscription, mailbox) MUST carry identity and
tenancy fields from day one, even while single-user. We do not add `ownerId` /
`tenantId` later; we design them in now and keep authorization permissive until
the multi-user story is turned on.

### III. Test-First (NON-NEGOTIABLE)
TDD is mandatory. For every requirement: write the contract test or unit test,
watch it fail, then implement. Red-Green-Refactor is enforced. Contract tests
are derived from the OpenAPI/MCP schemas and MUST fail before the handler
exists. No handler merges without a test that exercised it red-then-green.

### IV. Integration Testing At The Seams
Integration tests are required wherever components meet: HTTP handler ↔ store,
MCP tool ↔ HTTP service, delivery ↔ subscription matching, and auth ↔ tenancy.
Any contract change ships with an updated contract test in the same change. At
least one end-to-end test MUST drive a real agent round-trip: send via MCP,
receive via long-poll/stream, acknowledge.

### V. Observable & Debuggable
Every message carries a stable id and a correlation id; every API response is
structured JSON with machine-readable error codes (never bare 500s with prose).
Structured logging is required on the request path with the correlation id
threaded through send → match → deliver → ack. A human MUST be able to
reconstruct the life of a single message — and the full run of a crew (plan →
waves → reviews → done) — from logs alone.

### VI. Orchestration Rides On The Bus
Crew orchestration (spawning roled agents, task graphs, waves, review loops)
MUST be built on top of the message-bus primitives, not beside them. Crew
members coordinate by sending/receiving Postbox messages and by reading/writing
shared coordination state (presence, task claims, file reservations) through the
same service — there is a single source of coordination truth. Spawning a crew
member means launching a real bb agent; a spawned agent that dies MUST be
detected (liveness/heartbeat) and its in-flight work made safe (released claims,
re-queued tasks), never left silently stuck.

## Technology & Architecture Constraints

- **Stack**: TypeScript on Node.js (LTS, >= 20). ESM modules. Strict
  TypeScript (`strict: true`); `any` is forbidden in committed code — model
  real types or use `unknown` with narrowing.
- **Shape**: One service exposing (a) an HTTP/JSON API and (b) an MCP server
  wrapping the same operations. A persistence layer behind a storage interface
  so the v1 store (start simple — embedded SQLite or equivalent) can be swapped
  without touching handlers.
- **Delivery**: At-least-once delivery with explicit acknowledgement; consumers
  must tolerate duplicates (dedupe by message id). No message is silently
  dropped — undeliverable messages are retained and surfaced, never swallowed.
- **Identity**: An actor (agent or human) is addressable by a stable id.
  Messages are either direct (to an actor) or published to a topic that actors
  subscribe to. Tenancy scopes every query.
- **Crew spawner**: Crew members are spawned as real bb agents via a spawner
  abstraction (so the launch mechanism — bb CLI, plugin, or child process — can
  evolve without touching orchestration logic). Worker isolation (e.g. git
  worktree per worker) is opt-in. Per-role model, concurrency, and
  review-iteration caps are configurable.
- **No compatibility cruft**: This is a greenfield feature branch. Delete
  replaced code; no `processV2`, no migration shims, no dead parallel paths.

## Development Workflow

- Spec-Driven Development via GitHub Spec Kit: `/speckit-specify` →
  `/speckit-clarify` → `/speckit-plan` → `/speckit-tasks` → `/speckit-implement`.
  Code is not written ahead of an approved spec and plan.
- Quality gates, all BLOCKING before any change is considered complete:
  formatter clean, linter clean (zero warnings), type-check clean, all tests
  green. A red gate stops work until it is green.
- Each user story in a spec is an independently testable, independently
  shippable slice; the P1 story alone must constitute a viable MVP.

## Governance

This constitution supersedes ad-hoc practice. Any deviation must be justified in
the plan's Complexity Tracking section with a concrete reason the simpler,
compliant path was rejected. Amendments are made by editing this file with a
version bump and a dated note; the version bump follows semantic rules: MAJOR
for principle removals/redefinitions, MINOR for a new principle or materially
expanded guidance, PATCH for clarifications. All specs and plans are checked
against this document at `/speckit-plan` time.

**Version**: 1.1.0 | **Ratified**: 2026-11-06 | **Last Amended**: 2026-11-06
<!-- 1.1.0: added Principle VI (Orchestration Rides On The Bus) and crew spawner
     constraints to make crew orchestration a day-one pillar. -->
