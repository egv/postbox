# Phase 0 Research: Postbox

All functional unknowns were resolved in the spec's Clarifications session
(spawner = bb CLI, isolation = shared+reservations with worktree opt-in,
receive = long-poll, scale = ~10 agents). This document records the remaining
**technology** decisions and their rationale.

## D1 — HTTP framework: Fastify

- **Decision**: Fastify.
- **Rationale**: Schema-first by design — routes declare JSON Schema for
  validation and serialization, which aligns directly with Principle I
  (contract-first) and lets us feed the *same* TypeBox schemas used for OpenAPI
  and MCP. First-class pino integration (Principle V). `app.inject()` gives
  in-process request testing with no socket. Fast enough to be irrelevant at
  ~10 agents.
- **Alternatives**: Express (no built-in schema validation/serialization, weaker
  types); raw `node:http` (too much boilerplate for the contract surface);
  Hono (good, but Fastify's schema + pino story is the closest fit here).

## D2 — Single schema source: TypeBox

- **Decision**: Define every request/response/body as a TypeBox schema in
  `src/contracts/`; derive (a) Fastify validators, (b) the OpenAPI document, and
  (c) MCP tool `inputSchema`/`outputSchema` from them.
- **Rationale**: TypeBox *is* JSON Schema at runtime and infers static TS types
  via `Static<>`, so one definition yields compile-time types, runtime
  validation, OpenAPI, and MCP schemas — making transport parity structural
  rather than hand-maintained (Principle I). MCP tools require JSON Schema for
  inputs; reusing the HTTP schemas guarantees identical shapes.
- **Alternatives**: Zod + `zod-to-json-schema` (extra conversion step, lossy for
  some constructs); hand-written OpenAPI + separate MCP schemas (violates
  single-source, drifts); `@fastify/swagger` from Zod (still needs conversion).

## D3 — MCP server: official `@modelcontextprotocol/sdk`

- **Decision**: Use the official TypeScript MCP SDK; register one tool per bus/
  crew operation, each delegating to the same `services/` function the HTTP route
  calls. Run the MCP server over stdio (for a bb/Claude-registered local tool)
  and allow the HTTP transport too.
- **Rationale**: The MCP layer must be a *thin adapter* (Principle I); tools call
  services directly, so there is no second implementation. Official SDK tracks
  the protocol. Long-poll maps to a single tool call that blocks server-side
  (D6), so the receive operation is expressible as one MCP tool (FR-010/FR-029).
- **Alternatives**: Hand-rolled MCP JSON-RPC (reinvents the SDK); exposing only
  HTTP and relying on an external bridge (breaks native-tool goal).

## D4 — Storage: SQLite via better-sqlite3 behind a `Store` interface

- **Decision**: `Store` interface in `src/store/store.ts`; v1 implementation uses
  better-sqlite3 with explicit migrations; an in-memory `Store` backs fast tests.
- **Rationale**: Embedded, zero-ops, durable (WAL), and synchronous — which
  removes a class of race conditions and makes atomic task-claim / idempotent
  send trivial via transactions. Fits single-process ~10-agent scale (SC-011).
  The interface keeps handlers ignorant of the engine so it can be swapped
  (Principle: start-simple behind an interface).
- **Alternatives**: `node:sqlite` (newer, less battle-tested across Node 20);
  Postgres (ops overhead unjustified at this scale, but the `Store` interface
  leaves the door open); a pure in-memory store for prod (loses durability —
  violates FR-005).

## D5 — Identifiers: ULID

- **Decision**: ULIDs for message ids, delivery ids, crew-run/task ids.
- **Rationale**: Lexicographically sortable by creation time, so per-recipient
  inbox ordering by id is "best-effort by receive time" for free (spec
  assumption), while remaining globally unique and URL-safe. Correlation ids are
  also ULIDs.
- **Alternatives**: UUIDv4 (unsortable → needs a separate timestamp index);
  UUIDv7 (fine, but ULID's compact Crockford base32 is friendlier in logs/URLs).

## D6 — Long-poll implementation

- **Decision**: `GET /v1/inbox?wait=<seconds>` (and the equivalent MCP tool)
  blocks up to `wait` seconds. Implementation: an in-process per-actor event
  emitter woken on delivery; the handler races the wait timeout against a
  "message arrived for this actor" signal, then returns pending deliveries (or
  empty on timeout). Max `wait` is capped by config.
- **Rationale**: Simplest transport with 1:1 MCP parity (FR-010). No persistent
  connection to reconcile across HTTP and MCP. At ~10 agents an in-memory wakeup
  registry is ample; a cold fetch still works if no signal arrives (correctness
  does not depend on the emitter — it only reduces latency).
- **Alternatives**: SSE/WebSocket (rejected in clarify — awkward MCP parity);
  pure polling (higher latency / wasted calls).

## D7 — Crew member liveness: heartbeat + reaper

- **Decision**: Each spawned crew member registers presence and sends a heartbeat
  on an interval (via a presence/heartbeat operation). A periodic reaper marks a
  member dead after N missed intervals, then releases its reservations and
  re-queues its claimed task (bounded retries).
- **Rationale**: Satisfies FR-025/FR-027 and Principle VI (no silently stuck
  work). Heartbeat-over-the-bus keeps a single source of coordination truth
  rather than probing OS PIDs (which pi-messenger does for its file model;
  Postbox is a service, so heartbeats fit better and work if a worker is remote
  later).
- **Alternatives**: OS PID checks (host-bound, brittle); no liveness (violates
  the constitution's safe-recovery requirement).

## D8 — bb spawner adapter

- **Decision**: `Spawner` interface with a `BbCliSpawner` that shells out to the
  bb CLI (via `node:child_process`) to start an agent for a role, passing the
  role's system prompt/goal and the Postbox connection + member credentials as
  arguments/env; it captures the resulting bb thread id and stores it on the
  CrewMember for observability. A `FakeSpawner` (records spawn calls, lets tests
  drive a fake agent over the real bus) backs integration tests.
- **Rationale**: Keeps the launch mechanism behind an interface (clarify answer +
  constitution), yields real bb thread ids, and makes the orchestrator testable
  without launching real agents.
- **Open detail for tasks phase**: the exact bb CLI subcommand/flags to spawn a
  non-interactive agent with an injected goal — to be pinned against `bb guide`
  during implementation; the interface isolates this so it does not block design.
- **Alternatives**: direct child process of an agent binary (bypasses bb thread
  model — rejected in clarify); bb Plugin SDK (heavier coupling — rejected).

## D9 — Worker workspace isolation

- **Decision**: Default = shared checkout; workers coordinate edits via file
  reservations. Opt-in per-run `isolation: "worktree"` creates a `git worktree`
  per worker under a run-scoped path; reservations still apply.
- **Rationale**: Matches clarify answer; avoids a merge step in the default path;
  reservations give correctness for concurrent edits; worktree available when a
  run needs hard isolation.
- **Alternatives**: worktree-always (merge complexity in v1); shared-only
  (unsafe for true parallel edits).

## D10 — Tooling: Vitest, ESLint (typescript-eslint strict), Prettier

- **Decision**: Vitest for all test tiers; ESLint with `typescript-eslint`
  strict + `no-explicit-any` as error; Prettier for format. These are the
  BLOCKING quality gates (constitution Development Workflow).
- **Rationale**: Vitest is ESM/TS-native and fast with in-process Fastify inject;
  the lint rule set mechanically enforces the "no `any`" and clarity rules.
- **Alternatives**: Jest (slower ESM story); tsc-only (no lint enforcement).

## Resolved

No `NEEDS CLARIFICATION` remain. All Technical Context entries are concrete.
