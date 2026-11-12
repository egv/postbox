# Research: crew thread organization

## Authority and ownership

Decision: obtain `listRuns` then `getRun` and act only on their current member `bbThreadId`s. A run's coordinator is its root; no new thread or process-wide parent. Existing `RunDetail` exposes members, roles, activity and tasks in `bb-plugin-postbox/server.ts`. Metadata or similar titles cannot grant authority. Missing, deleted or archived coordinator means report a skip, never invent a parent.

## Native SDK

The installed SDK's `ThreadsArea` exposes `get`, `update`, metadata get/update, queue and interaction lists, `experimental_listDescendants`, `experimental_listCascade`, and `archive`/`archiveAll`. Cascade preview describes visible affected descendants; include hidden/archived descendants in a separate complete descendant inspection and fail closed when any relevant state is unknown. Inspect actual result types and success fields rather than assuming a resolved promise succeeded. Explicitly pass `pluginId: "postbox"` on metadata calls in every host. Use environment SDK data to distinguish unmanaged from managed/unknown; do not assume a missing environment is safe. No project preference mutation.

## Manual edits and names

Store the last successfully applied title and parent independently. Change a field on subsequent reconciliation only when its current value equals its last managed value. A legacy title may be adopted for an authoritative coordinator or worker only when it exactly matches the historical spawner format `postbox ${role} ${runId}` for that member and run. Preserve other titles, including manually renamed coordinators, and pre-existing non-null parents on legacy adoption, including manually grouped roots and members. Otherwise preserve a pre-existing custom title/parent. Metadata must validate version and run/member identity before use. Use a bounded cleaned crew tag/brief, role ordinal, claimed task and issue reference; no generated title service.

## Cleanup and timing

Only done/stopped runs and idle/error members are candidates; preserve pinned, queued, pending interaction, active, starting, stopping and background operations. Check every cascade descendant against authoritative membership and safety; a skipped child blocks archiving its coordinator. Managed worktree output and unknown safety skip. Re-read run, thread, queues, interactions, environment and cascade immediately before each archive; treat a changed or failed read as skip/error. Never unarchive or unpin. Preview performs reads only, including no metadata writes.

Subscribe to native lifecycle/activity events; coalesce serialized reconciliation, trigger on engine activity for task changes and reconcile at startup. Early thread events can precede persisted member IDs: schedule a later pass on engine activity/commit, and startup repairs missed events. Catch/report failures without failing orchestration; retry on later events or explicit operation. Dispose subscriptions and pending work. Do not poll BB state to infer lifecycle.

Alternatives rejected: titles/metadata as identity (foreign risk), synthetic group agent (clutter), optimistic cascade (loss risk), periodic BB polling (misses event semantics), separate backfill script/policy (drift).

The operator confirms installed/public SDK and live BB are 0.6.132; current FleetOS worktrees report `managed: false` and `workspaceProvisionType: unmanaged`. These facts inform adapter tests, not assumptions about other environments. Metadata updates cannot delay or interrupt a turn. The temporary host can read existing Postbox RPCs through public `sdk.plugins.callRpc`; inject `{listRuns, getRun}` into the exact same exported controller.
