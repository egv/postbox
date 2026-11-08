# Implementation Plan: Postbox Sidebar Panel (bb plugin UI)

**Branch**: `002-postbox-sidebar-panel` | **Date**: 2026-11-08 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/002-postbox-sidebar-panel/spec.md`

## Summary

Give Postbox a native face in bb: a **bb plugin** that adds a "Postbox" sidebar
entry opening a panel with (1) a crew-run list + live run-detail (task graph,
members with bb-thread links, reviews) and pause/resume/cancel/steer controls,
and (2) a per-actor inbox browser. The panel is a **client of the 001 engine**
and talks to it only through a **plugin server proxy** that holds the engine
base URL and (multi mode) a bearer token as a secret setting — so the credential
never reaches the browser/mobile client. Live updates are **periodic polling**.
The feature also makes a small **additive, read-only extension to the 001
engine** — list crew runs, list actors, read a given actor's inbox — which the
panel needs and which does not change any existing 001 behavior.

Two work surfaces: **(A) 001 engine additions** (new read endpoints, same
TypeScript service) and **(B) the plugin** (`bb-plugin-postbox`: server proxy +
React panel).

## Technical Context

**Language/Version**: TypeScript 5.x. Engine additions: Node ≥ 20 (existing
Postbox package, strict tsc). Plugin: `@get-bb/plugin-sdk` (pinned to this bb),
React frontend bundle + Node server bundle built by `bb plugin build`.

**Primary Dependencies**: Engine side — existing Fastify + TypeBox + MCP SDK +
better-sqlite3. Plugin side — `@get-bb/plugin-sdk` (frontend runtime + backend
factory), React (provided by the SDK runtime), the engine's HTTP API as the
upstream.

**Storage**: No new store. Engine reads hit the existing SQLite store via new
`Store` methods. Plugin persists only its **settings** (engine base URL;
secret bearer token) via the SDK settings surface.

**Testing**: Engine additions — Vitest contract + integration + MCP parity, same
as 001. Plugin — bb plugin test harness for the server proxy (credential never
forwarded to the client) and view-model mapping; a live
`bb plugin install . && bb plugin dev` loop for the panel.

**Target Platform**: bb plugin rendering on bb desktop, web, and mobile; plugin
server runs in the bb host; engine reachable at a configured base URL
(default local loopback).

**Project Type**: bb plugin (frontend `bb.app` + backend `bb.server` + `bb.skills`)
plus an additive change to the existing single-service engine.

**Performance Goals**: run-detail reflects engine changes within 5s (SC-002) via
polling every few seconds; panel usable on mobile (SC-003).

**Constraints**: credential never in client traffic/bundle (SC-005); no change
to existing 001 behavior (SC-008) — additions are new read-only endpoints only;
every view reaches a definite state (SC-006).

**Scale/Scope**: single operator per connection, tenant-bounded; ~10-agent-scale
engine (inherited from 001). Observe + control + read inboxes; authoring out of
scope.

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

The project constitution governs the Postbox engine. It applies in full to the
**engine additions (A)** and in spirit to the **plugin (B)**.

| Principle | Gate | Status |
|-----------|------|--------|
| I. Contract-First, Transport-Dual | New engine reads defined as TypeBox schemas → OpenAPI + MCP tools + validation, like all 001 ops. The plugin↔server boundary has its own typed RPC contract. | PASS |
| II. Agents-First, Multi-User-Ready | New reads are tenant-scoped from the credential (multi) / default tenant (local), same as 001. Plugin proxy keeps the token server-side. | PASS |
| III. Test-First (NON-NEGOTIABLE) | Engine reads get contract/integration tests written red-first. Plugin proxy credential-isolation + mapping get focused tests. | PASS |
| IV. Integration Testing At Seams | Engine read ↔ store; plugin server ↔ engine (proxy); existing 001 suite stays green (regression gate). | PASS |
| V. Observable & Debuggable | New reads log with correlation ids; structured error envelopes reused. Panel surfaces explicit error states. | PASS |
| VI. Orchestration Rides On The Bus | Unaffected — the panel observes/controls crews via the existing bus-backed API; no new orchestration path. | PASS |

**Initial gate: PASS.** No violations.

**Post-design re-check: PASS.** The design adds only read endpoints to the
engine (no change to existing ops) and isolates the credential in the plugin
server. No new complexity requiring justification.

## Project Structure

### Documentation (this feature)

```text
specs/002-postbox-sidebar-panel/
├── plan.md              # This file
├── research.md          # Phase 0 — plugin SDK surfaces + proxy/polling decisions
├── data-model.md        # Phase 1 — engine read shapes, plugin settings, view-models
├── quickstart.md        # Phase 1 — install + validation scenarios
├── contracts/           # Phase 1 — engine read endpoints + plugin RPC contract
└── tasks.md             # Phase 2 — created by /speckit-tasks
```

### Source Code (repository root)

```text
# (A) Engine additions — in the existing package
src/
├── contracts/messaging.ts   # + ActorList / InboxView read schemas
├── contracts/crew.ts        # + CrewRunList read schema
├── store/store.ts           # + listCrewRuns, listActors, listInboxForActor
├── store/{memory,sqlite}    # implementations of the three read methods
├── services/{crew,actors,bus}.ts  # + list/read service methods (read-only)
├── http/routes/*            # + GET /crew/runs, GET /actors, GET /actors/:id/inbox
└── mcp/tools/*              # + postbox_crew_list / postbox_list_actors / postbox_actor_inbox

# (B) The bb plugin — a new package (scaffolded by `bb plugin new postbox`)
bb-plugin-postbox/
├── package.json             # bb.{name,description,branding,server,app,skills}
├── server.ts                # backend: settings (baseUrl + secret token), RPC proxy to engine
├── app.tsx                  # frontend: sidebar nav entry + Postbox screen
├── src/
│   ├── panels/RunList.tsx   # crew-run list
│   ├── panels/RunDetail.tsx # task graph + members (thread links) + reviews + controls
│   ├── panels/Inbox.tsx     # per-actor inbox browser
│   ├── api.ts               # typed client over the plugin RPC
│   └── poll.ts              # periodic polling hook
└── skills/postbox/SKILL.md  # operating notes for the plugin
```

**Structure Decision**: Keep the engine additions inside the existing package so
they reuse the `Store`, schemas, and test harness (additive, non-breaking). The
plugin is a separate scaffolded package (`bb-plugin-postbox/`) because it has its
own build (`bb plugin build`), SDK dependency, and lifecycle. The frontend talks
**only** to the plugin server (typed RPC); the server is the sole holder of the
engine base URL + token and the only thing that calls the engine HTTP API.

## Complexity Tracking

> No constitution violations. Section intentionally empty.
