# Final-review authority and confinement corrections

Status: independently accepted for offline implementation at SHA-256
`731574594aafc186ec6c975f000047a91ef3d35724a448da9c2bac4990179607`
(the accepted bytes are preserved with the evidence; implementation review is
separate).
The first candidate 2fea697 received NEEDS_WORK; passing tests did not establish
its missing authority/reference/authenticated-adapter boundaries.

1. Retry is operator-only as intended by 018. Within withCrewTransaction, after
   the run/tenant lookup and BEFORE any replay lookup, call requireOperator. Crew
   planners/workers/reviewers cannot submit a new retry or replay an operator's
   committed envelope. HTTP/MCP and both stores must reject with FORBIDDEN and
   leave tasks, revisions, records, activities, members/reservations and wakes
   unchanged. Ordinary operator replay retains its existing semantics.
2. MemoryStore values are detached snapshots, matching SQLite row/JSON behavior.
   Audit every getter/list/compound result and mutation input/returned row for
   aliases; deep-copy nested data such as messages, config, tags, dependencies
   and activity. A continuation cannot read fresh references after commit or
   rollback and mutate state without the guarded write API. Both-store tests
   cover delayed reads/mutation of member/review and nested values after a
   rejected thenable AND a successful synchronous callback, with unchanged
   persisted data/revisions. This closes a capability escape in the already
   approved synchronous-transaction contract; it is not a new transport feature.
3. A single configured external bearer authenticates ONE actor, so it cannot
   represent every native crew member. Do not invent delegation or trust actor
   headers in multi mode. Fail closed on member-scoped native tools whenever
   cfg.token is present, before any identity lookup/fetch or mutation. Return an
   actionable bounded error directing clients to existing per-member authenticated
   HTTP/MCP credentials. External panel RPCs and start actions retain their
   credential's actor, which is not necessarily an operator; service-side role
   checks remain authoritative. They never claim member identity. Local embedded
   member tools continue resolving calling thread IDs.
   Narrow the adapter contract/docs accordingly. This is the minimal safe scope;
   delegated member credentials and shared-user pools remain research-only.

Fake multi-auth regressions seed an operator and multiple member credentials in
a synthetic tenant, exercise authenticated planner request/amendment attribution
and worker/reviewer separation, prove arbitrary x-postbox-actor headers cannot
change the token actor, and prove native member tools with one shared bearer do
not issue requests for either member. No credentials or live provider are used.

All fixes require causal RED/GREEN, fresh combined checks and a new exact-revision
independent review. No runtime, settings, installed/shared-source or deployment
action is authorized or performed by this addendum.
