# Validation guide

Use Node 24: `export PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH`. Never launch real bb agents or modify a live database. Use fake spawners and isolated temporary SQLite.

1. Run the new focused tests before implementation; record actual failure showing missing behavior, not import/compilation failure alone.
2. Exercise a submitted graph with one accepted sibling, a claimed original and independent ready work. Report technical blocker, preserve evidence, submit bounded planner amendment with separate design and implementation nodes. Assert original blocked at both completed-awaiting-review points and ready only after both independent current-attempt SHIPs. Check IDs, attempts, reservations and historical reviews.
3. Exercise concurrent claim/patch/review using two SQLite connections and MemoryStore; stale revision fails atomically, exact idempotent retry succeeds after restart, altered reuse conflicts. Assert no partial writes after invalid cycles, cross-run IDs, authorization or injected write failure.
4. Verify owner decision and independent work, explicit resolution, and separately a same-run independently reviewed external-code handoff. Compare HTTP, MCP and plugin semantics and panel activity.
5. Sequentially run `npm test`, `npm run lint`, `npm run build`, and from `bb-plugin-postbox`, `npx tsc --noEmit`. Record actual output and independent review in evidence.md.
