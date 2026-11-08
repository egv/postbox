# Implementation Plan: Autonomous (Self-Driving) Crews

**Branch**: `003-autonomous-crews` | **Date**: 2026-11-08 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/003-autonomous-crews/spec.md`

## Summary

Make a Postbox crew drive itself: a spawned planner/worker/reviewer bb agent
gets (a) the Postbox crew tools and (b) a role brief, and autonomously plans,
works, and reviews through the existing 001 engine until the run is done — with a
one-liner starter (brief + repo) and live visibility in the 002 panel. No change
to 001's or 002's existing behavior.

**Central technical decision (the feature's main risk):** *how a spawned bb agent
is granted the crew tools and bound to its own crew-member identity.* `bb thread
spawn` has no per-thread MCP flag; bb agents get tools via their provider +
agent-configuration. The plan's chosen approach: the **bb-plugin-postbox plugin
exposes the crew protocol as bb agent tools**, and each tool resolves the calling
thread → its crew member (the engine already stores each member's `bb_thread_id`)
→ acts as that member's actor. This is provider-agnostic and solves identity
cleanly. It refines FR-001's "attach the MCP server" wording to "grant the tools
via the plugin's agent-tool surface" (same capability, better mechanism). A
**spike validates this bb mechanism before the rest is built.**

## Technical Context

**Language/Version**: TypeScript. Work lands mostly in `bb-plugin-postbox/`
(agent tools + CLI starter + role briefs) with small additive touches to the 001
engine if the tools need a new read (e.g. resolve member by thread id).

**Primary Dependencies**: feature 001 (crew engine + `BbCliSpawner` + crew
endpoints), feature 002 (plugin + panel), `@get-bb/plugin-sdk` (agent-tool + CLI
surfaces), the bb thread spawner.

**Storage**: none new. Reuses 001's crew_run/crew_member/task/review.

**Testing**: Unit/integration for the agent-tool handlers (thread→member
resolution, each protocol call) and the starter, using the engine's test
harness + a faked bb context. **One real end-to-end** autonomous run against a
tiny sample repo is the live acceptance check (needs real bb agents; validated
in bb, like 002's live-checks).

**Target Platform**: bb host (plugin agent tools + CLI), engine reachable over
its HTTP API; spawned agents run in the run's working context.

**Project Type**: additive — bb plugin capabilities (agent tools + CLI) + role
briefs in the spawner path, over the existing engine.

**Performance/Scale**: inherits 001 (~10 concurrent agents, single engine).

**Constraints**: must not change existing 001/002 behavior (FR-016, SC-008);
agents confined to the working context + reservations (FR-015, SC-007); bounded
by the review cap + pause/cancel (FR-011/012/013).

**NEEDS CLARIFICATION / spike**: the exact bb Plugin SDK agent-tool API and
whether a tool handler can (1) see the calling thread's id and (2) be scoped to
crew threads. Resolved by a spike in research.md + validated first in
implementation.

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| Principle | Gate | Status |
|-----------|------|--------|
| I. Contract-First, Transport-Dual | The crew protocol already has HTTP+MCP contracts (001). New agent tools are a thin surface over the same engine operations; the role-brief + starter are documented contracts. | PASS |
| II. Agents-First, Multi-User-Ready | This feature *is* agents-first. Identity is the member's actor (tenant-scoped); tools act as that member. | PASS |
| III. Test-First (NON-NEGOTIABLE) | Agent-tool handler logic (thread→member resolution, protocol calls, error paths) and the starter get tests red-first. The real-agent e2e is a live check (like 002). | PASS |
| IV. Integration Testing At Seams | tool handler ↔ engine; spawner ↔ role brief; starter ↔ engine. 001/002 suites stay green (regression gate). | PASS |
| V. Observable & Debuggable | Agent actions already log via the engine (plan/claim/outcome/review) with correlation/run ids; the panel shows them. | PASS |
| VI. Orchestration Rides On The Bus | Agents drive the run through the existing bus-backed crew endpoints — no new orchestration path; this is exactly the principle realized. | PASS |

**Initial gate: PASS.** The one open item is a *mechanism* unknown (how bb
attaches tools to a thread), not a principle conflict — resolved by the spike.

**Post-design re-check: PASS** (assuming the spike confirms the agent-tool
approach; if it doesn't, research.md's fallback — a working-context MCP config
file — keeps the design within the same principles).

## Project Structure

### Documentation (this feature)

```text
specs/003-autonomous-crews/
├── plan.md ├── research.md ├── data-model.md ├── quickstart.md
├── contracts/   # agent-tool contract, role-brief contract, starter contract
└── tasks.md     # /speckit-tasks
```

### Source Code (repository root)

```text
# (A) bb-plugin-postbox — the agent-facing surface (most of the work)
bb-plugin-postbox/
├── server.ts                # + register crew agent tools (plan/claim/report/review/heartbeat/status)
│                            #   each resolves calling thread → crew member → acts as its actor
├── crew-tools.ts            # agent-tool handlers + thread→member resolution
├── role-briefs.ts           # planner/worker/reviewer role brief text (incl. "run checks before done")
└── (cli)                    # `bb postbox crew "<brief>" --repo <path>` starter → engine

# (B) Engine (feature 001) — additive only, if needed
src/
├── services/crew.ts         # (maybe) getMemberByThreadId lookup for tool identity resolution
└── http/routes/crew.ts      # (maybe) GET /crew/members/by-thread/:threadId  (additive read)
└── services/spawner.ts      # role brief wired into the spawn prompt (extends existing prompt)
```

**Structure Decision**: Put the autonomy surface in the **plugin** (agent tools +
CLI + role briefs) because that's where bb exposes tools to agents and where the
starter lives; keep engine changes additive and minimal (at most a
member-by-thread read used for tool identity). The spawner already injects a
prompt — extend it with the role brief. Agents call the plugin's crew tools,
which call the existing engine endpoints as the resolved member.

## Complexity Tracking

> No constitution violations. The single notable risk (bb tool-attach mechanism)
> is tracked as a spike in research.md, not a principle deviation.
