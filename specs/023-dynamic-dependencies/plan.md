# Implementation plan: Dynamic dependencies

## Technical context

TypeScript strict ESM, Fastify/TypeBox HTTP, MCP and bb plugin adapters, MemoryStore and better-sqlite3. Existing Node 24 linked dependencies; no new packages. Test with Vitest and fake spawner, never real agents. The run is the concurrency and tenant boundary. Existing SQLite migration conventions must support old persisted runs without touching a live DB. Spec Kit setup scripts that change branch or global feature metadata are not run because the operator fixed the worktree/branch and requires reserved paths; templates are resolved/read without those side effects.

## Constitution check

Contract first: design contracts here, then update HTTP/OpenAPI and MCP/plugin schemas before handlers. Test first: each implementation phase writes tests and records meaningful RED before code. Integration: both stores, HTTP/MCP/plugin seams, existing real-agent round-trip retained, but no new tests launch agents per brief. Observability: actor, source and revision activity persisted. Orchestration uses existing crew service/bus and tenant/auth, not a separate coordinator. Strict TS and no compatibility clones. Post-design check: all gates pass in design; review remains pending.

## Design

Read `data-model.md`, `contracts/api.md`, and `research.md` as normative implementation details. Atomic store commands encapsulate read, validate, revision and all graph/claim/review/state writes. SQLite immediate transactions protect concurrent connections, not merely JavaScript synchronous calls; MemoryStore rollback is equivalent. The same acceptance helper drives readiness and summaries; review duplicate guard precedes writes. No stale run object may be written after an awaited spawn/wake. Keep accepted work untouched and present review-needed versus shipped accurately.

## Project structure and likely touched paths

- Domain and persistence: `src/domain/types.ts`, `src/domain/taskgraph.ts`, `src/store/store.ts`, `src/store/memory.ts`, `src/store/sqlite/schema.ts`, `src/store/sqlite/sqlite-store.ts`.
- Orchestration/auth/lifecycle: `src/services/crew.ts`, `src/services/role-briefs.ts` if planner guidance is needed.
- Interfaces: `src/contracts/crew.ts`, `src/contracts/openapi.ts` if registration requires it, `src/http/routes/crew.ts`, `src/mcp/tools/crew.ts`, `bb-plugin-postbox/crew-tools.ts`, `bb-plugin-postbox/server.ts`, `bb-plugin-postbox/app.tsx` and relevant panel components where present.
- Tests: `tests/unit/taskgraph.test.ts`, `tests/integration/store.contract.test.ts`, new `tests/integration/crew.dynamic-dependencies.test.ts`, `tests/contract/crew.contract.test.ts`, existing plugin/panel tests or focused new tests; documentation `README.md`, `bb-plugin-postbox/README.md` as needed. Exact paths should be reserved before every edit.

## Complexity tracking

No constitution deviation is intended. Existing explicit legacy outcome behavior is a required public compatibility contract, not a parallel version. New persistence is necessary for durable audit and CAS; no separate identity or GitHub integration is introduced.

## Review and delivery gates

Design is a separate task and must receive independent SHIP before production tests or implementation. Subsequent serial tasks each need independent SHIP. Full test, lint, build, plugin TypeScript checks run sequentially with Node 24. Record actual RED/GREEN and review evidence; no claims of deployment.
