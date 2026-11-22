# Implementation and governance

1. Preserve PR9 and the dirty shared checkout; develop only in the independent
   `/private/tmp/postbox-review-recovery-028` clone. Inspect and independently
   review this design before production edits.
2. Extend existing crew contracts/status/claim view and dual HTTP/MCP adapters.
   Add the native member tool with the existing bearer fail-closed boundary.
   No public SDK additions, schema migration, source deletion or live recovery.
3. Reuse append-only crew records (`review_recovery` and
   `review_recovery_resolution`) for provenance, budget and exact replay. Derive
   pending/resolved/superseded/operator status from records plus current task.
   Recoveries are narrowly eligible when task is parked at review.attempt+1,
   NEEDS_WORK is the latest review, no prior retry resolution exists, and no
   competing structured request exists. Revalidate all conditions at resolution.
4. In submitReview's existing atomic boundary record the cap event before
   maybeCompleteRun. Eligible pending recovery prevents finalization, not worker
   claim. After commit ensure/wake planner. Existing ensurePlanner/death/timeout/
   resume paths also handle pending recoveries. Durable bus notices use an
   opaque per-record nonce plus planner ID; guarded key reuse cannot replace
   another message. Signal bus observers only after commit. Notification/spawn
   failure leaves the committed record and cannot turn a committed review into
   a reported rollback. A single serialized recovery maintenance pass runs at
   max(heartbeat cadence, 60 seconds) in standalone and embedded engines. It checks
   current autonomous/executing state, pending recoveries and live planner before
   each admission, honors global all-member headroom, and retries failed initial
   planner delivery. It records durable planner-dispatch intents before awaits,
   at most three new planner launches per recovery; after that unavailable
   planner produces needs_operator status/normal pause. Existing healthy planner
   notice retries don't launch another agent. No pass overlaps itself; shutdown
   cancels future passes and awaits the bounded in-flight maintenance pass before
   closing the store. Maintenance reissues the actionable host wake on each pass
   while pending, even if its retained inbox notice already exists; wake success
   is not proof of delivery/ack and never resolves the request.
   All immediate/death/timeout/resume/periodic recovery launches share those same
   durable dispatch intents. A 30-second unresolved dispatch becomes UNKNOWN,
   not proof of stopped child. No replacement may be launched for that recovery
   until settlement/explicit operator action; status becomes needs_operator.
   After restart, an expired dispatch whose reserved member never joined is
   likewise UNKNOWN. Late settlement is observed, cannot reactivate a retired
   member, and cannot access a closed store. This bounds maintenance availability
   without falsely claiming native process settlement; real-host gate stays open.
5. Resolution only admits executing autonomous runs/live planners. New attempt
   is prior parked attempt+1; normal applyReview cap is unchanged, so a rejection
   of the extra attempt parks immediately. At most cap+1 automatic work attempts
   per task; an operator may separately recover through existing authority.
6. Existing accepted sibling rows, attempts/reviews, graph, current reservations
   and source remain unchanged. Reporting already released old reservations;
   recovery must not release the holder's reservations for a different task.
7. Capture same-record review context in a typed claim field. Make expectedAttempt
   mandatory for outcomes/reviews after coordinator retry; check before mutations.
   Reject planner amendments reopening cap-parked tasks without exact operator
   authorization and all member resume. Reject new non-decision requests on
   cap-parked tasks before writes; extra-attempt technical failures become
   needs_decision. This avoids creating a request that no supported actor can clear.
8. Bus notice creation uses the existing store transaction for message+delivery;
   defer WakeupRegistry.signal until outer commit. Validate any saved nonce-key
   hit matches sender, destination and exact minimal body before accepting it.
   Planner wake explicitly directs status.reviewRecoveries -> recover-review
   with a concrete diagnosis or escalate. Retry commits then heals/wakes workers;
   post-commit failures remain observable and do not report committed work rolled
   back. The maintenance pass also retries worker healing for ready recovered
   tasks after a post-commit spawn failure, without creating new work attempts.

## Complexity tracking

The original cap required owner recovery. This explicit, independently reviewed
contract adds exactly one diagnosed coordinator intervention after that bound;
unbounded retries and an increased global cap were rejected. P1 feedback and P2
coordinator recovery are independently testable and P1 is a viable smaller fix.
Principle IV's real-agent roundtrip is not claimed by synthetic development;
its separate release gate remains OPEN under the user's runtime HOLD. No
constitutional completion, deployed correctness or adoption is claimed.

## Validation

Retain causal baseline RED for new contracts and stopped-crew reproducer. Test
Memory and SQLite, real loopback HTTP and MCP adapters/native-tool harness, bus
fetch/ack, duplicate/lost response replay, role/tenant/attempt/revision/decision
denials with unchanged snapshots, rollback, late results, existing SHIPs and
dependencies, replacement planner and budget exhaustion. Exercise explicit pause
and owner blocker vetoes. Re-run applicable full tests/lint/root+plugin types,
private engine/plugin builds and packaged fake SDK gate sequentially. Freeze
exact source/artifact hashes and obtain independent OpenAI review. Record limits;
no real agents/providers/target calls or runtime install.
