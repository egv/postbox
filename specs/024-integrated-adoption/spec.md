# Integrated main-plugin adoption candidate

Status: design awaiting independent acceptance. Date: 2026-11-12.

The pinned ADOPTION.md / manifest in thread storage are normative input and
acceptance contracts. Base engine is PR8 ed9393ec6339fef3f7deba20abf345fa473b9f1b;
prepared source snapshot is aececd7624fda8e8633529ae418bccc9d37ec7ce373416e2598b26546595aabb.
This feature integrates existing authorized 015/018/019/021/022/023 behavior in
one main Postbox plugin. No new crew, live agents in validation, installed or
shared-source writes, runtime adoption, live SQLite access, migration rehearsal,
settings/sidebar changes, watcher or shared-pool behavior are in scope.

## Requirements

1. Preserve all behaviors in ADOPTION's matrix. Preserve prior contracts and
   current-attempt SHIP gates. Resolve every mechanical conflict and review all
   overlaps semantically. Do not carry 017 reservation scoping, its migration or
   tests; retain global held-path protection and the absolute-key workaround.
2. Manual retry, territory declaration/update, task graph mutations, claims and
   reviews share synchronous atomic persistence and revision semantics in both
   stores. Rollback restores all affected state, revisions and deferred signals.
   Concurrent stale graph patches must conflict after a retry/territory change.
3. EmbeddedEngine.onActivity has matching runtime and declarations. Observers
   run only after durable successful commit, see committed state/revision, and
   cannot roll back orchestration. No rollback activity or wake escapes.
4. One main native RPC contract includes retry, cleanup/audit, coordination and
   existing operations. Preserve structured error.status and the exact unknown-
   response idempotency envelope; typed conflicts require a fresh action.
5. Compose the member overview and coordination view under one selected-run
   identity and shared polling. Retain numbering, native runtime truth, stale/
   unknown states, hidden-thread navigation, recovery and readable timelines.
6. Organizer disposal stops scheduling immediately, unsubscribes once and
   asynchronously drains work already begun. No new work starts after disposal;
   none remains after disposal resolves. Engine shutdown follows organizer drain.
   Existing preferences/history/ownership are loaded before first reconciliation.
7. Handoff uses one organizer writer. Preserve canonical postbox.organization
   metadata, manual field relinquishment and pending intents. No inference of
   ownership from arbitrary names. Cleanup retains its full fail-closed safety.
   The installed legacy helper is not rewritten. Its unload and in-flight native
   writes must be proven settled in the later window before main activation;
   isolated simulation must not pretend its synchronous dispose supplies drain.
8. Produce exact candidate commit/tree/artifact pins, focused causal RED/GREEN,
   combined full checks, actual packaged SDK fake-host proof with disposable
   SQLite and fake SDK agents, and independent exact-revision review. Historical
   component results remain separate. Real backup rehearsal/adoption remain
   explicit later gates and cannot be inferred from synthetic evidence.

## User stories and status

P1: An operator has one offline-reviewable main plugin containing the previously
accepted behavior and coordination fix, with exact source/build evidence. Its
synthetic run moves through the historic dependency sequence with preserved
SHIP work; no runtime adoption is implied. This is one integration slice of
existing product stories, not separate partial deployments of each feature.

P2: A maintainer can observe new-controller shutdown completion and prepare a
serialized legacy-helper handoff without losing preferences or metadata. Delayed
writes, queued calls, failed work, startup and setting-change races are covered.
Actual legacy-helper settlement and deployed-host behavior remain later gates.

Additive contracts: report/review accept optional expectedAttempt; retry accepts
paired optional key/expectedRevision with durable results. Existing v1 callers
without attempt identity retain legacy semantics; only supplied identity can
reject a delayed old message after a new claim/completion. No unversioned
provenance guarantee is invented. Manual retry cannot bypass an unresolved
structured coordination request. See plan for atomic and idempotency semantics.

Governance exception/status: the owner's explicit offline prohibition supersedes
Principle IV's live-agent gate for this preparation. No live gate is reported as
passed; release-complete/adoption status remains blocked pending its separate
authorization. The exception and combined P1 slice are recorded here and in plan.
