# Version 1 additive crew contracts

POST `/v1/crew/runs/{runId}/tasks/{taskId}/recover-review`

```json
{"key":"unique-request","expectedRevision":12,"reviewId":"exact-review-id","action":"retry","guidance":"Diagnosis and concrete correction/tests"}
```

All five fields required; nonblank strings, nonnegative integer revision,
action retry|escalate, no additional fields. 200 returns saved Task snapshot;
400 INVALID_BODY, 403 FORBIDDEN, 404 NOT_FOUND, 409 CONFLICT. Same service method
via `postbox_crew_recover_review` with crewRunId/taskId and the same body fields;
native `crew_recover_review` resolves member identity and takes taskId+body.
The configured shared bearer restriction for native member tools remains.

Claim response's existing id/description/attempt gains optional reviewFeedback
with exact id/attempt/decision/feedback. Status gains reviewRecoveries entries:
reviewId, taskId, attempt (parked attempt), feedback, status
(pending|retried|escalated|superseded|needs_operator). Entries are tenant/run scoped.
No raw record can instruct a different task or count as authorization.

Ordinary pending inbox event body:
`{type:"crew_review_recovery",runId,taskId,reviewId,attempt}`.
It carries no claim and confers no authority. Standard fetch and explicit ack
remain available; status, not inbox order or prose, is authoritative.

For coordinator-retried tasks, outcome/review without expectedAttempt returns
409 CONFLICT; stale expectedAttempt does likewise before effects. The former
legacy optional field remains optional on other tasks. Resume is operator-only
(members return 403). Planner amend of a cap-parked task conflicts unless its
request has exact explicit operator authorization; a new non-decision request
for such a task conflicts before writes. No new authority
to generic retry, plan replacement, operator decisions or pause override exists.
