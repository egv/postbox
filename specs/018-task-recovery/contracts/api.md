# Contracts: 018

- `POST /crew/runs/:id/tasks/:taskId/retry` accepts `{ "guidance": string, "description"?: string }`. Guidance and any supplied description must be nonempty after trimming. The caller must be authorized in the same tenant; task must belong to the run, be `needs_human`, and run must be paused or executing. Invalid requests return existing structured errors and mutate nothing.
- Success returns the refreshed task (or existing run view, consistently with other crew routes); it preserves task ID and reviews, increments attempt, clears claim, appends guidance to worker context, records operator/task/guidance/revision activity and derives ready/blocked from current-attempt prerequisite SHIP. It leaves a paused run paused and schedules an executing run.
- MCP `postbox_crew_retry_task` accepts `crewRunId`, `taskId`, `guidance`, optional `description` and delegates to the same service. Plugin RPC exposes the same fields/validation and result. Panel displays a form for each parked task; errors retain both inputs and success refreshes task/activity. Resume remains explicit.
- Old-attempt reviews remain readable but cannot ship the fresh attempt or unblock dependents. Summaries use live task state, avoiding stale needs-human counts.
- FR-007: A claim after rework includes the latest review feedback in its returned description context. The persisted task description and review history remain unchanged; HTTP, MCP and the plugin claim adapter retain the context.
- Finished or dead members cannot claim tasks after recovery and resume; a live replacement may claim them. Run and task eligibility are validated together inside the recovery transaction.
- Finished or dead reviewers cannot submit reviews; a live replacement can review normally. Coordinator territory updates are unaffected.
- Claim feedback selects the latest prior non-SHIP review even when recovery or failure creates an attempt gap.

- Run status includes a bounded `awaitingReview` boolean for each task, true only when it is completed and has no review for its current attempt. A second review for a current attempt is rejected without mutation.
