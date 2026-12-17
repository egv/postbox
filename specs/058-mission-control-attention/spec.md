# 058 — Who is Mission Control waiting for?

Extends 030 (private crew input), 043, 052 and 053. `waiting_owner` names the supervisor inbox, not necessarily a human author. Operators need to distinguish a decision from a parked technical dependency without opening that inbox.

## Acceptance criteria

1. Project **current** held `waiting_owner` questions only. Validate planning phase or exact task and attempt. Ignore answered, superseded, delivered and terminal work. Read the current persisted question delivery, not the snapshot embedded at ask time. Never mutate delivery, authority, claims, attempts, or execution state on read.
2. Classify each hold once, in this order: **Deferred** while a supervisor snooze is in the future (include safe reason category and ISO UTC expiry); **Overdue** when unresolved and the current reminder budget is exhausted (including the second cycle after rearm); otherwise **Needs Supervisor** for technical coordination or **Needs Author** for a human decision. Expiry alone is not exhaustion. Retain the audience on overdue and deferred items. No private question, deferral text, evidence, event/item IDs, routing or identities may cross the 030 boundary. Detailed reasons remain private.
3. Effective undecided approvals and explicit human gates still count as Needs Author. Fold decisions and amendments for local and shared requests; authorized but unapplied work, obsolete attempts and terminal runs must not resurrect approvals. Execution failure and independent operator triage are not human approvals. Preserve failure triage, quota state and run lifecycle buckets.
4. Add optional `attention` indicators to board and task projections with `kind`, safe `reason` and optional `deferredUntil`. `ownerNeeded` and `needsAuthorTasks` mean **Needs Author**, not every hold. Count distinct runs per indicator across active and needs-attention buckets, and distinct tasks per indicator on boards. A mixed run may count in multiple columns. Show the earliest expiry per deferred reason on a run and each affected task's own expiry. History does not contribute. Preserve old clients and tolerate snapshots without the new fields.
5. Keep BB and standalone console counters, run rail, board, cards and X-Ray consistent, including planning-only holds and claimed tasks. Public web views remain redacted. Keep task/operator controls independent of presentation. No new polling, historical scans or per-task SQL. The status tool mirrors the board classification.

## Regression cases

Orobas #156: an expired technical deferral with five attempts is Overdue. #166 and #169: two technical holds snoozed on one run are two Deferred tasks, one Deferred run and zero author summons. An active owner question must count even while other workers execute. Approved Spec 055/057 requests and completed Spec 054 work must not show stale badges.
