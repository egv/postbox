# Implementation Plan: Postbox — Agent Message Bus & Crew Orchestrator for bb

**Branch**: `001-agent-message-bus` | **Date**: 2026-11-06 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/001-agent-message-bus/spec.md`

## Summary

Postbox is a single TypeScript/Node service that gives bb agents a reliable
message bus (direct + topic messaging, at-least-once delivery with ack,
request/reply) and a crew orchestrator (spawn planner/worker/reviewer bb agents
that turn a brief into a task DAG, execute it in parallel waves, and review to
SHIP/NEEDS_WORK/MAJOR_RETHINK). The same operations are exposed over an
HTTP/JSON API and an MCP server generated from one shared schema source, so
transport parity is structural, not maintained by hand. State lives in an
embedded SQLite store behind a storage interface. Crew members are spawned as
real bb agents via a spawner adapter that shells out to the bb CLI; they
coordinate purely through Postbox (presence, file reservations, messages).
Everything carries tenant + identity fields from day one so multi-user is an
enforcement switch, not a rewrite. v1 targets up to ~10 concurrent agents in a
single process.

## Technical Context

**Language/Version**: TypeScript 5.x on Node.js ≥ 20 LTS, ESM modules, `strict: true` (no `any`)

**Primary Dependencies**: Fastify (HTTP) · `@modelcontextprotocol/sdk` (MCP server) · TypeBox (single JSON-Schema source → Fastify validation + OpenAPI + MCP tool schemas) · better-sqlite3 (embedded store) · pino (structured logging) · ulid (sortable ids) · node:child_process (bb spawner)

**Storage**: SQLite (better-sqlite3) behind a `Store` interface; one DB file per deployment

**Testing**: Vitest — unit (domain), integration (service↔store, mcp↔service, spawner), contract (generated from TypeBox/OpenAPI, run against both HTTP and MCP)

**Target Platform**: Node server on macOS/Linux, reachable at localhost or a configured URL; spawns bb agents on the same host

**Project Type**: Single web-service project (one package exposing HTTP + MCP + a thin CLI entrypoint)

**Performance Goals**: median direct send-to-available-recipient delivery < 1s under light load (SC-011); long-poll wakes promptly on arrival

**Constraints**: single process, no external broker; at-least-once delivery, no silent message loss; crew member liveness via heartbeat with safe recovery (release reservations, re-queue tasks)

**Scale/Scope**: up to ~10 concurrent agents / one crew (SC-011); design must not preclude later scale but v1 does not add horizontal scale to reach it

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| Principle | Gate | Status |
|-----------|------|--------|
| I. Contract-First, Transport-Dual | One TypeBox schema source generates OpenAPI + MCP tool schemas + runtime validation; MCP is a thin adapter over the same service layer. | PASS — see `contracts/`, research "single schema source" |
| II. Agents-First, Multi-User-Ready | Every operation non-interactive + idempotent where applicable; `tenantId`/`ownerId` on every entity from day one; `AUTH_MODE=local` relaxes enforcement with identical semantics. | PASS — see `data-model.md` |
| III. Test-First (NON-NEGOTIABLE) | Contract tests generated from schemas fail before handlers exist; TDD red→green enforced per task. | PASS — enforced in tasks phase |
| IV. Integration Testing At Seams | Integration suites for handler↔store, mcp↔service, delivery↔subscription, spawner↔bb (faked bb), auth↔tenancy; ≥1 e2e agent round-trip. | PASS |
| V. Observable & Debuggable | pino structured logs; `correlationId` threaded send→match→deliver→ack; crew-run lifecycle (plan→wave→review→done) logged; machine-readable error codes, never bare 500s. | PASS |
| VI. Orchestration Rides On The Bus | Crew orchestrator consumes the same bus/presence/reservation services; spawner launches real bb agents; heartbeat liveness + safe recovery. | PASS |

**Initial gate: PASS.** No violations → Complexity Tracking left empty.

**Post-design re-check (after Phase 1): PASS.** The data model and contracts keep the single-schema-source, tenancy-everywhere, and bus-backed-orchestration guarantees; no new complexity introduced.

## Project Structure

### Documentation (this feature)

```text
specs/001-agent-message-bus/
├── plan.md              # This file
├── research.md          # Phase 0 — stack decisions & rationale
├── data-model.md        # Phase 1 — entities, schema (DDL), state machines
├── quickstart.md        # Phase 1 — runnable validation scenarios
├── contracts/           # Phase 1 — openapi.yaml + mcp-tools.json
└── tasks.md             # Phase 2 — created by /speckit-tasks (NOT here)
```

### Source Code (repository root)

```text
src/
├── contracts/           # TypeBox schemas (single source of truth)
│   ├── common.ts        # ids, tenant/actor refs, error envelope
│   ├── messaging.ts     # send/fetch/ack/subscribe/request/reply
│   ├── crew.ts          # crew run, task graph, review, presence, reservation
│   └── openapi.ts       # assembles schemas → OpenAPI document
├── domain/              # pure logic, no I/O
│   ├── ids.ts           # ULID generation
│   ├── taskgraph.ts     # DAG validation, wave/ready computation
│   ├── review.ts        # SHIP/NEEDS_WORK/MAJOR_RETHINK loop state machine
│   └── errors.ts        # typed error codes
├── store/               # persistence behind an interface
│   ├── store.ts         # Store interface
│   ├── sqlite/          # better-sqlite3 implementation + migrations
│   └── memory.ts        # in-memory Store for fast tests
├── services/            # application services (the operations)
│   ├── bus.ts           # send, deliver, fetch (poll + long-poll), ack
│   ├── topics.ts        # subscribe/unsubscribe, publish fan-out
│   ├── requestreply.ts  # correlation + server-side deadline
│   ├── presence.ts      # join/leave/activity, heartbeat/liveness
│   ├── reservations.ts  # reserve/release, dead-holder auto-release
│   ├── crew.ts          # orchestrator: plan→waves→review→done/stopped
│   └── spawner.ts       # Spawner interface + bb-CLI adapter
├── http/                # Fastify server + routes (bind services to HTTP)
├── mcp/                 # MCP server (bind same services to MCP tools)
├── obs/                 # pino logger + correlation-id middleware
├── config/              # env/config loading (AUTH_MODE, limits, per-role models)
└── index.ts             # entrypoint: wire store+services, start HTTP + MCP

tests/
├── contract/            # generated from contracts; run vs HTTP and MCP
├── integration/         # service↔store, mcp↔service, spawner (faked bb), crew e2e
└── unit/                # domain: taskgraph, review, ids
```

**Structure Decision**: Single web-service package. The HTTP and MCP layers are
thin bindings over one `services/` layer, which is the only caller of `store/`.
`contracts/` holds the single TypeBox schema source consumed by HTTP validation,
MCP tool registration, and OpenAPI generation — making transport parity
(Principle I) structural. `domain/` stays I/O-free so task-graph and review logic
are unit-testable without a store or network.

## Complexity Tracking

> No constitution violations. Section intentionally empty.
