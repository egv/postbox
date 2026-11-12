# Quickstart: 015

Use the existing dependencies and Node 24: `export PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH` (Node 25 native SQLite ABI is incompatible). Do not start real crews in tests.

Run focused helper, contract, MemoryStore and SQLite tests. Confirm auth/login overlaps auth, billing and authors do not, empty territory remains listed, tenant and terminal runs are excluded, and each newly overlapping pair receives one event on both sides. Test invalid inputs and exactly-one coordinator update, concurrent updates, persistence and reopening old databases. Then run `npm run build`, `npm run test`, `npm run lint`, `npm run typecheck`, and in `bb-plugin-postbox`, `npx tsc --noEmit`.

Regression: build an old file database with feature 017's old reservation index and held rows, upgrade and reopen twice; rows survive, cross-run `schema.sql` reservations are allowed, and same-run and NULL/bus duplicates are refused. See tasks.md for RED evidence.

Assumption: linked Git worktrees of one repository are peers regardless of `bbProject`. Different repositories and tenants remain isolated. Exercise this with a real temporary Git repository and linked worktree, while retaining each checkout for file work.
