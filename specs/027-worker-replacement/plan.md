# 027 implementation plan

## Summary and technical context
TypeScript scheduler-only change in src/services/crew.ts, on independent clone of
PR9 176c440. Both MemoryStore and disposable SQLite already expose synchronous
transaction() and member reservation support. No transport/schema changes. Relevant
regressions belong in tests/integration/crew.replacement-027.test.ts; existing elastic,
healing, roles, liveness and combined PR9 suites remain regression gates.

## Constitution check / governance
Contract-first: scheduling semantics are FR1–FR6 in spec.md; external API unchanged.
TDD: record causal RED before modifying production; deterministic integration at
actual services/reaper/store boundaries. Observable: retain normal member-joined/
member-dead/task-claim history. Bus remains existing Postbox architecture.
P1 is independently testable/shippable; P2 is guard coverage. Independent design
review precedes code, exact-candidate review follows combined gates. No new real
crew/agent acceptance is authorized, so the constitution's real-agent send/receive/
ack release gate remains deferred, as on the pinned base; fakes cannot satisfy it.
Complexity tracking: offline candidate status only, not constitutional release or
runtime acceptance. No constitution edit or new compatibility layer.

## Algorithm and atomic boundary
1. Observe initial READY role keys and bound per-role spawn attempts by
   min(initialReadyForRole, effective per-run cap). This retains bounded failure
   behavior even when the spawner rejects every attempt.
2. For each attempted addition, run Store.transaction synchronously. Reload the
   authoritative run, tasks and members. Require executing state (reviewing cannot claim), current
   matching READY work, and role-matching available live workers fewer than ready
   tasks. Derive busy member IDs from current claimed/in_progress tasks (distinct
   members, not historical claimedBy on completed tasks).
   Resolve and validate the worker-kind role/prompt before reserveMember; handle
   unknown/non-worker/lookup failures as a skipped role with warning, allowing
   other valid demand to continue. Unknown legacy LIVE roles still consume slots.
3. Recheck aggregate worker-kind live members < workerConcurrency and current
   claimed/in_progress tasks < workerConcurrency. Per-run kind uses the run-frozen
   role roster; unknown legacy roles conservatively consume worker slots.
4. Recheck existing countLiveCrewWorkers(tenant) < config.maxWorkers, preserving
   its actual all-live-member accounting. Reserve actor+spawning member within this
   same transaction. Generic transaction avoids incrementing graph revision for a
   no-op decision; rollback must not leave a partial actor/member.
5. Invoke existing spawnMember with the reserved member AFTER the transaction;
   pass the captured validated RoleDefinition through an optional internal argument
   so worker spawnMember does not repeat a fallible lookup after reservation. All
   request construction/external spawn failures retain its normal try/catch and
   mark that exact reserved member dead with failure activity. Existing non-worker
   caller behavior remains unchanged. Normal success/failure activity remains. Fresh reservation checks repeat after
   awaits. A stopped/paused run receives no further reservations. A command already
   dispatched before a stop has existing completion handling, not new cancellation.
No await inside admission transaction; no stale snapshot subtraction or new queue.

## Cause audit
Compare exact scaleWorkers bytes in pinned PR9/PR10 and read supplied snapshot
fields, preserving SHA-256s. Audit pinned reaper's actual predicate separately:
last Postbox presence heartbeat age against configured livenessWindowMs, not native
thread tool-output timestamps. Presence.lastHeartbeatAt and member DTO heartbeat
are distinct; do not assert why the installed member was reaped without evidence.

## Sequential validation / delivery
Focused both-store causal RED/GREEN; complete root suite, lint/format, root+plugin
TypeScript, private engine/plugin builds and packaged SDK fake-host harness. No real
host/provider calls or deployment. Copy private dependencies; do not link writable
outputs into frozen/shared trees. Record source inventories, exact commit/tree,
patch/artifact/evidence hashes, protected PR9/PR10 pins and independent OpenAI review.
Prepare a separate draft PR; no merge. Report supervisor scope/tests and genuine
blockers. Keep 017/issue7, 026 and storage/log cleanup separate.

## Design-review corrections

The first design was NEEDS_WORK: reviewing admission was not claimable, and a
second role lookup could strand a pre-reserved member. Corrected admission is
executing-only, with pre-reservation worker definition validation and captured
definition passed to spawnMember. Both-store tests must cover reviewing READY ->
no reservation -> executing heal, unknown/non-worker legacy READY roles, injected
role lookup failure while valid other demand heals, and no orphan spawning actor.
Global counter safety claim is limited to this worker admission transaction;
reviewer/planner bootstrap or distributed engine coordination is not changed or
claimed globally serialized by this patch.
