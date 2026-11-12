# Implementation Plan: Task recovery (018 FR-001–006)

## Summary

After 015 lands, recover one parked task in place with operator guidance and an optional revised description, preserving task identity, review history and successful siblings. Expose the same operation via HTTP, MCP and plugin RPC/panel. No new run or automatic recovery.

## Technical Context

TypeScript strict / Node >=20, Fastify/TypeBox, existing crew service, MemoryStore and SQLite, and bb-plugin-postbox panel. Use existing dependencies. Recovery is an atomic tenant/run/task-scoped operation: validate run is paused or executing and task is `needs_human`, trim and require guidance, reject a supplied blank description, clear claim, increment attempt, retain history, append guidance to worker-visible task context, and set ready only if every dependency is shipped, otherwise blocked. Record actor, task, guidance and revised description in activity. An old-attempt SHIP must never satisfy the new attempt. Update counts from current state rather than stale summary snapshots.

Paused stays paused until explicit Resume, which ensures replacement workers and reviewers when prior members finished. Executing recovery schedules/wakes work using existing scheduling and caps. Preserve all reservation and review semantics when unused. The panel provides a compact form per parked task, keeps entered values visible on error, and refreshes on success.

## Constitution Check

Contract first, tenant-scoped and noninteractive HTTP with MCP adapter; test-first RED evidence required for every behavior; HTTP/store, MCP/service and panel/RPC seam coverage; activity records recovery. No new orchestration path. Complexity tracking: see the verification deviation below. Existing SQLite data and review history must survive upgrades and repeated opens.

## Structure and Verification

Serialize shared `src/services/crew.ts`, domain, contract and route changes after 015. Touch `src/store/*`, `src/mcp/tools/crew.ts`, `bb-plugin-postbox/server.ts`, panel and focused tests as necessary. Use `PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH` for all checks; Node 25 has an incompatible native SQLite ABI. Run `npm run build`, `npm run test`, `npm run lint`, `npm run typecheck`, and plugin `npx tsc --noEmit`. Never start real crews in tests.

FR-007: On claim, append the latest preceding rework review feedback to the returned task context only, without changing its stored description or review history. Both HTTP and MCP claims already return the claim description; the plugin adapter must preserve that context. Do not change review caps or scheduling. Memory transactions must also roll back task mutations if recording recovery activity fails.

Retired (`finished` or `dead`) workers cannot claim recovered work after resume; only live replacement workers count toward and use capacity. Validate the run inside the same immediate transaction as the task and activity mutation, then schedule against committed state.

Retired reviewers likewise cannot review a fresh attempt; replacement reviewers retain the existing review rules. Coordinator territory updates retain their separate eligibility semantics.

Review feedback selection uses the highest prior non-SHIP attempt, including gaps caused by parking and explicit recovery.


## Complexity Tracking: corrected regression evidence

The initial recovery RED used an incorrect route and omitted authentication, so
it did not demonstrate the intended missing capability. This cannot establish
first-pass TDD chronology. The operator subsequently ran the corrected complete
prerequisite/retry/resume/dependent lifecycle tests against the pre-change HEAD
in a separate fixture: both MemoryStore and SQLite failed at the authenticated
`/v1/.../retry` request with `expected 404 to be 200`. Both tests then passed
against the implementation. This is post-implementation regression validation,
not a claim that the original feature implementation followed complete TDD.
Later feedback, rollback, retired-member, and attempt-gap changes have their own
observed RED evidence recorded in tasks.md. The operator accepts the documented
chronology deviation for this run; behavior, correctness review, and all final
gates remain required. Remaining new behavior must be tested RED before code.

This preserves truthful evidence while allowing independent review of the
completed implementation; a passing suite alone is not treated as proof that
the first failure was valid.

Reviewer-facing status includes a per-task `awaitingReview` boolean derived from completed state and absence of a current-attempt review. Reject any duplicate current-attempt review before mutation. The registered MCP retry schema advertises and validates required guidance and optional description, matching the service contract.
