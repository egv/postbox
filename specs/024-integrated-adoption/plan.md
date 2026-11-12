# Integration plan

## Constitution check

Contract-first: inherited 015/018/019/021/022/023 contracts remain authoritative;
new internal transaction/notification/lifecycle contracts are below. No new
agent operation or breaking HTTP/MCP version. Test-first: observe causal RED
before each integration correction. Cross-store, transports and packaged SDK
seams are required. No real provider or agent is used by validation; existing
OpenAI threads are used only for explicitly requested independent development
review. No Spec Kit setup scripts alter shared feature metadata. Complexity tracking: the explicit owner instruction forbids real agents and
provider calls in validation. This overrides the local Principle IV real-agent
round-trip requirement for this offline preparation. Preserve synthetic MCP
send/receive/ack transport coverage; an actual real-agent gate is deferred and
NOT passed. This candidate may become reviewable/offline SHIP, but it is not
constitutionally release-complete or adopted until separately authorized live
acceptance. No new owner permission is needed to obey that existing prohibition.
The integration is one P1 independently reviewable/shippable offline slice of
already accepted features, rather than six new product stories. P2 is lifecycle
hardening, independently testable, required for this combined adoption candidate.
Replace obsolete generic partial transaction with a single complete atomic
implementation rather than maintaining divergent rollback mechanisms.

## Persistence and activity contract

Store.transaction<T>(synchronous callback): generic atomic scope for initial run
creation and paired territory overlap events. Uses the same synchronous callback
rejection and immediate SQLite boundary as withCrewTransaction. Memory rollback
covers all mutable maps and activity, including revision and idempotency records.
Nested scopes use savepoint semantics in BOTH stores: an inner failure restores
all inner writes/revisions/idempotency entries and removes its callbacks even
when the outer caller catches the error. Outer rollback discards everything in
that outer scope. Every callback rejects async functions before execution and
rejects/poisons thenables returned by ordinary functions using PR8's guard;
no asynchronous mutation is allowed to escape. Commit failure rolls back writes
and discards callbacks before any dispatch. withCrewTransaction
performs its existence/CAS check inside transaction and retains ordinary mutation
revision increments. Existing claimed-task/review protections remain unchanged.

Store.afterCommit(callback): defer until the outermost successful transaction
returns; discard on rollback. Callbacks are FIFO in registration order after outer commit. Reentrant commits
append to the dispatch queue after already queued callbacks, without recursive
dispatch. Observer exceptions are isolated and cannot report a committed write
as rolled back. Outside a transaction, recordActivity calls afterCommit only
AFTER insertCrewActivity returns successfully, so failed insertion never signals.
Both stores cover caught inner failure, outer rollback, ordering/reentrancy and
thenable rejection. SQLite additionally exercises a genuine deferred-constraint
commit failure; Memory has no physical commit-failure mode and is not presented
as having exercised one. CrewService.recordActivity appends
first, then registers a notification; EmbeddedEngine.onActivity delegates to the
service. No awaited callback or observer writes are placed inside a transaction.
Reuse this transaction boundary for 018 retry and 015 territory/start writes;
retry validates eligibility and live member rules, retains guidance/reviews,
increments attempt, and only wakes after commit. Current-attempt review helpers remain the only readiness/awaitingReview
authority. Every result/review reads authoritative task, run, claim owner/member
and attempt inside its synchronous boundary; no pre-await task snapshot is
written after awaiting. Retry ends the old claim. Calls arriving before a new
claim/completion fail their state/claim checks. Add optional expectedAttempt to
report/review HTTP, MCP and plugin tools so an explicitly earlier-attempt result
is rejected even after the same worker reclaims or a new completion exists.
Adapters preserve supplied identity; role prompts require returned attempt for
newly claimed/reviewed work. Existing unversioned v1 callers retain their legacy
semantics and cannot prove the provenance of a delayed message without this
field; do not claim wire-level stale-message rejection for those calls.

Retry gains additive paired key/expectedRevision fields. When supplied, durable
kind=retry records retain the exact successful result and unknown-response retry
returns that result without a second attempt/guidance. Changed payload/key
reuse conflicts; CAS conflicts mutate nothing. Legacy calls without these fields
retain 018 behavior. The panel always supplies both via PR8 command envelopes.
A task with an unresolved structured request cannot use legacy retry to bypass
its decision/planner flow; resolve that request first. Both-store regressions
exercise prior-attempt report/review rejection with expectedAttempt, duplicate
retry, current-attempt SHIP, and graph CAS conflict after retry/territory.

## Source composition

Start an independent local clone from PR8. Use only immutable prepared snapshot
inputs; reverse 017 in a private staging copy, never in the original snapshot.
Three-way merge all changed prepared files against the pinned common base.
Resolve conflicts by combining features, never wholesale service/UI replacement.
Keep PR8 store guards/CAS/idempotency and 018 feedback/retry with 015 territory;
retain 021 hidden spawn and 019/022 organizer/member modules and tests. Do not
ship legacy .operator proxy/generator as an alternate candidate. Update skills,
HTTP/MCP/OpenAPI and native RPC to the union of accepted capabilities.

## Organizer lifecycle and preference handoff

Controller.dispose(): Promise<void>, idempotent; marks disposed synchronously,
unsubscribes immediately, rejects queued/new explicit calls and waits for the
serial tail already executing. Concurrent dispose calls return the same promise. Timers/listeners/wakes are
cancelled or rendered inert synchronously; already-started policy may finish,
queued/new operations reject without starting. Failed work still settles the
drain; startup/settings handlers check disposal before acting. Lifecycle hooks
return this promise, and an actual packaged SDK fake-host test must demonstrate
that its lifecycle awaits the hook before engine closure. If the host does not
await it, implementation remains blocked pending a host-supported observable
shutdown barrier; a Promise return by itself is not proof. Registration
reads stored visibility/organization choices and imports the explicit history
catalog before scheduling startup work. Listener wiring and settings changes
retain canonical metadata ownership and serialized policy. Test with delayed
native writes, failed finalization and manual edits across handoff/restart.

A prior legacy helper cannot be granted a drain method by installing the new
main plugin. Model it honestly: old native work completes, then helper unload is
confirmed, then main is activated with carried preferences/history. Test that
activating early is unsafe and the proposed serialized procedure avoids overlap.
New candidate disposal must provide an observable future drain boundary. The
later deployment checklist still requires an actual old-helper quiescence/unload
receipt; no fake host establishes the live host's state. Do not add a second
controller, global lease registry, new owner prompt or live migration.

## Serial work and acceptance

A. Independent design review before production integration or new production
   tests. Allowed beforehand: private clone/dependencies, baseline tests and
   source analysis. Record the reviewer response verbatim and design digest.
B. Import existing accepted regression families; record initial failures at
   absent seams. Add focused cross-store transaction/afterCommit, retry/CAS/
   territory and native lifecycle/RPC/member composition tests, record RED.
C. Implement store/service/embed union, transport and UI/controller integration
   in reviewed scope; require focused GREEN and preserve existing tests.
D. Sequential full test/lint/root TS/plugin TS/engine and plugin builds; actual
   packaged server harness. Synthetic wide/mobile rendering. Independent review
   of final commit and rerun gates when corrections justify it.
E. Draft PR or exact patch, source/artifact hashes and updated adoption record.
   No merge, deployment, live backup rehearsal or acceptance run.
