# Quickstart & Validation: Postbox

Runnable scenarios that prove the feature works end to end. Each maps to spec
user stories (US#) and success criteria (SC#). Contracts live in
[contracts/openapi.yaml](./contracts/openapi.yaml) and
[contracts/mcp-tools.json](./contracts/mcp-tools.json); entities in
[data-model.md](./data-model.md).

## Prerequisites

- Node.js ≥ 20 LTS, the `bb` CLI on PATH, a git repo to point a crew at.
- Install & build: `npm ci && npm run build`
- Quality gates (must be green — constitution): `npm run lint && npm run typecheck && npm test`

## Run the service

```bash
# local mode: auth relaxed, default tenant
POSTBOX_DB=./postbox.db AUTH_MODE=local npm start   # serves HTTP on :7000, MCP over stdio
```

Register the MCP server with bb/Claude so agents get the `postbox_*` tools
(stdio transport); the HTTP API is simultaneously available at
`http://localhost:7000/v1`.

## Scenario 1 — Direct messaging + ack (US2, SC-005)

```bash
# Register two actors
A=$(curl -s :7000/v1/actors -d '{"displayName":"A","kind":"agent"}' -H 'content-type: application/json' | jq -r .id)
B=$(curl -s :7000/v1/actors -d '{"displayName":"B","kind":"agent"}' -H 'content-type: application/json' | jq -r .id)

# A sends to B (idempotent)
curl -s :7000/v1/messages -H "content-type: application/json" \
  -d "{\"destKind\":\"actor\",\"dest\":\"$B\",\"body\":{\"hello\":\"world\"},\"idempotencyKey\":\"k1\"}"

# B fetches (immediate), then acks
curl -s ":7000/v1/inbox"              # as B (actor resolved from auth/local header)
curl -s :7000/v1/inbox/ack -H "content-type: application/json" -d '{"messageIds":["<id>"]}'
```

**Expected**: send returns `messageId` + `deliveredTo:1`; B's first fetch shows
the message with `senderActorId=A`; after ack, a second fetch is empty; sending
again with `idempotencyKey:k1` creates no duplicate. **Parity check**: the same
flow via the MCP tools `postbox_send` / `postbox_receive` / `postbox_ack`
yields identical results (SC-008).

**Long-poll (SC-011)**: call `GET /v1/inbox?wait=30` as B, then have A send —
the blocked call returns promptly, not after 30s.

## Scenario 2 — Crew run from a brief (US1, SC-001/002/003)

```bash
curl -s :7000/v1/crew/runs -H "content-type: application/json" -d '{
  "brief":"Add a /health endpoint with a test",
  "workingContext":{"repoPath":"/path/to/sample-repo","baseBranch":"main","isolation":"shared"},
  "config":{"mode":"autonomous","workerConcurrency":3,"reviewIterationCap":3}
}'   # => { id, state:"planning" }

# Watch it progress
curl -s :7000/v1/crew/runs/<id>    # planning → executing/reviewing → done
```

**Expected lifecycle**: a **planner** bb agent is spawned (visible as a
`CrewMember` with a `bbThreadId`) and submits a task graph; the graph is
validated as a DAG; **workers** claim ready tasks (≤ `workerConcurrency` at
once) and no task starts before its deps complete (SC-002); each completed task
gets a **reviewer** decision in {SHIP, NEEDS_WORK, MAJOR_RETHINK}; NEEDS_WORK
re-queues up to the cap then marks `needs_human` (SC-003, no infinite loop); the
run reaches `done` with a summary. `getCrewRun` shows the full task graph with
per-task status throughout.

**Validation hooks for tests** (use `FakeSpawner`): integration tests drive fake
planner/worker/reviewer agents over the *real* bus + crew endpoints, asserting
wave ordering, concurrency cap, and review convergence without launching real
bb agents.

## Scenario 3 — Presence & reservations (US3, SC-004)

```bash
curl -s :7000/v1/presence/heartbeat -d '{"currentActivity":"editing auth.ts"}' -H 'content-type: application/json'  # as worker1
curl -s :7000/v1/presence                                   # lists online peers + activity
curl -s :7000/v1/reservations -d '{"path":"src/auth.ts"}' -H 'content-type: application/json'   # worker1 => 201
curl -s :7000/v1/reservations -d '{"path":"src/auth.ts"}' -H 'content-type: application/json'   # worker2 => 409 RESERVATION_CONFLICT
```

**Expected**: presence lists each online actor + activity; the second reserve on
the same path is denied; when a holder stops heartbeating, the reaper releases
its reservation and re-queues its claimed task (SC-004) — assert in an
integration test by advancing time and stopping heartbeats.

## Scenario 4 — Topics & request/reply (US4/US5, SC-006)

```bash
# B and C subscribe; A publishes; D (unsubscribed) gets nothing
curl -s :7000/v1/topics/builds/subscriptions -X PUT      # as B, then as C
curl -s :7000/v1/messages -d '{"destKind":"topic","dest":"builds","body":{"status":"green"}}' -H 'content-type: application/json'  # as A

# Request/reply with deadline
curl -s :7000/v1/requests -d '{"dest":"'$B'","body":{"q":"ready?"},"deadlineSeconds":10}' -H 'content-type: application/json'  # blocks
curl -s :7000/v1/replies  -d '{"correlationId":"<corr>","dest":"'$A'","body":{"a":"yes"}}' -H 'content-type: application/json'   # as B
```

**Expected**: B and C each get an independently-ackable copy, D gets none; the
request call returns B's correlated reply before the deadline, or a `408`
timeout result (never a lost request) otherwise.

## Scenario 5 — Multi-user isolation (US6, SC-007)

```bash
AUTH_MODE=multi npm start
# With tenant-1 credential, attempt to address a tenant-2 actor/topic/crew → denied; no cross-tenant data.
# Missing/invalid Bearer → 401 UNAUTHENTICATED before any side effect.
```

**Expected**: 0 cross-tenant reads/addresses succeed; 100% of unauthenticated
requests rejected pre-side-effect. P1–P5 behaviors unchanged within a tenant.

## Observability check (SC-009)

For any `messageId` or crew-run `id`, grep the pino logs by `correlationId` /
run id and reconstruct the full lifecycle (message: accepted→matched→
delivered→acked; crew: plan→waves→reviews→done/stopped).
