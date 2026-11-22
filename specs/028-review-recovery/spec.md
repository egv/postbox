# Reliable review rework and bounded coordinator recovery

Base: reviewed PR9 `176c440706f7addf56ac006cb841b4364c1b01cc`. This is a
separate offline candidate; it neither changes that pin nor adopts it.

## Observed problem

The Onboarding supervisor (`thr_dfk5znsxcn`) reports that a worker never received
a concrete reviewer finding, resubmitted unchanged work twice, and exhausted
three reviews. The supervisor stopped instead of arranging correction. Its
subsequent operator continuation repaired the workflow. This is UI-observed
testimony, not a live database audit. PR9 already appends the latest rejecting
review to the next claim; the installed legacy path did not do that.

## P1: Deliver feedback with the work

FR1. Each rework claim includes the exact latest earlier non-SHIP review as
typed `reviewFeedback: {id, attempt, decision, feedback}` and in its existing
description context. Task descriptions and historical reviews stay immutable.
HTTP, service MCP and native tools return the same context. No review is inferred
from matching prose, a different task/run/tenant, or a later attempt.

## P2: Let the coordinator resolve a technical review stop

FR2. An autonomous run exhausting ordinary reviews on NEEDS_WORK with nonblank
feedback creates an immutable `review_recovery` record keyed by the exact review
ID, carrying task, parked attempt, reviewer and feedback. While eligible pending
recovery exists the run remains executing and the planner is woken/healed.
Status contains `reviewRecoveries`; bus notices carry IDs, with full context in
status. Notifications are idempotent per review and planner member and retained
in the normal acknowledged bus inbox. A replacement planner receives the same
request. No native timestamp is a proof of failed delivery or of settled work.

FR3. A live same-run planner may resolve an eligible record once through
`recover-review`, with an exact key/revision/review ID, action `retry` or
`escalate`, and nonblank diagnosis/guidance. `retry` grants ONE additional work
attempt per task across the entire run, increments attempt, clears the old claim,
preserves graph/source/reviews/accepted siblings, and includes diagnosis in the
next claim. A failed additional attempt remains parked. It does not reset the
configured review cap or grant another recovery. SHIP still requires an
independent reviewer on the current attempt before unblocking dependents.

FR4. `escalate` records the diagnosis and returns the task to operator attention.
MAJOR_RETHINK, blank feedback, worker failures and owner-decision blockers do not
gain automatic retry authority. Pending structured requests veto recovery. A
manually paused/cancelled/terminal run does not recover. Generic operator retry
remains operator-only; planner recovery is a distinct narrowly checked operation.
An explicit operator retry supersedes any pending recovery for that task.

FR5. Authority, review/task/run/attempt, pending requests, unused budget and
revision are checked in one synchronous store transaction. Authorization precedes
replay; identical already-committed keys replay before stale-revision rejection,
changed payload conflicts, fresh stale keys conflict, rollback leaves no state,
records, messages, wake or revision changes. Replays never rerun a correction.

FR6. For a task that has received coordinator recovery, both outcome and review
must carry matching expectedAttempt; unversioned/late results conflict, including
the same worker reclaiming the task. Legacy behavior for other tasks is unchanged.
Only operators can resume paused runs. Planner graph amendments cannot reopen a
task currently parked by a cap/recovery (including escalated/exhausted recovery)
without an exact explicit operator-authorized request; operator retry remains
the ordinary explicit route. These guards close inherited alternate
paths rather than silently widening planner authority.

FR7. Every unresolved structured request affecting the task vetoes recovery.
Declining such a request does not itself resolve the cap event; recovery is
re-evaluated against the actual parked attempt and latest review. Resolving via
escalation, operator retry, or newly blocked eligibility reruns normal completion.
A new owner-decision request vetoes completion's recovery guard even before that
request is appended. Replays are bound to authenticated original planner plus
run/task/review/action/guidance/revision. A replacement uses a fresh key and current
revision; the original still-live authorized planner can replay its own saved
detached snapshot without writes, touch, heal or wake.

FR8. A new in-scope pending change request on a cap-parked task is rejected
without effects unless it requires an operator decision. Such a decision may
authorize the exact legacy graph amendment (explicit operator action, outside
the autonomous retry budget) or decline it. If the extra attempt reports a
technical dependency, retain the blocker but park needs_human and make its
request needs_decision instead of an unresolvable pending request. Unrelated
technical-dependency behavior is unchanged.

## Release boundary

No live engine, FleetOS source, installed/shared plugin, settings or live SQLite
is changed. Tests use fake spawners/providers and disposable filesystem/databases.
This does not solve arbitrary scope decisions or promise perpetual convergence.
Real host delivery/lifecycle, constitutional real-agent roundtrip, consistent
backup and adoption/deployment remain separately authorized release gates.
