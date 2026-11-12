# Quickstart: 018

Use existing dependencies and Node 24: `export PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH` (Node 25 native SQLite ABI is incompatible). Do not start real crews in tests.

In MemoryStore and SQLite tests, park a prerequisite, retry with guidance, verify paused state and fresh attempt, resume with replacement members, SHIP the new attempt, then verify dependent readiness and eventual run completion. Check old SHIP cannot unblock, successful siblings and reviews survive, executing recovery schedules, counts update, invalid and cross-tenant/run requests do not mutate, and panel errors retain input. Exercise HTTP, MCP and RPC. Run `npm run build`, `npm run test`, `npm run lint`, `npm run typecheck`, and plugin `npx tsc --noEmit`.
