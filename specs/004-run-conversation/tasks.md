# Tasks 004 — Run Conversation (human-readable crew timeline)

Dependency-ordered, reverse-engineered from the shipped code to mirror the real
units of work. Each task names the files it touched and is independently
reviewable. The spec is narrative (no numbered FRs); tasks reference its three
"What we built" items (**W1** timeline, **W2** conversation view, **W3**
agent-thread click), its **Decisions** (**D-engine**, **D-append**), and its
**Acceptance** bullets — see [plan.md](./plan.md) for those labels.

> Constitution: no `interface{}`/`any`, no `time.Sleep`, keep it simple, delete
> old code rather than versioning it. No commits/branches/PRs — leave work in the
> checkout for operator review.

## T0 — docs (spec-kit artifacts) · process
Write `specs/004-run-conversation/plan.md` and
`specs/004-run-conversation/tasks.md` (this file) by reverse-engineering the
shipped code; mirror the real units of work and reference the spec's W1–W3 /
Decisions / Acceptance. **Depends on:** —

## T1 — domain: activity event type + taxonomy · W1
In `src/domain/types.ts` add the `CrewActivityKind` closed union (the 13
transition kinds: `run_started`, `member_joined`, `plan_submitted`,
`task_claimed`, `task_completed`, `task_failed`, `review`, `guidance`,
`run_paused`, `run_resumed`, `run_cancelled`, `member_dead`, `run_complete`) and
the `CrewActivityEvent` interface (`id`, `tenantId`, `crewRunId`, `kind`,
nullable `actorId`/`role`/`taskId`/`detail`, `summary`, `createdAt`) with godoc
explaining append-only + the role grouping. **Depends on:** T0

## T2 — store: crew_activity schema + Store methods + both backends · W1, D-append
Add the `crew_activity` table and the `ix_crew_activity_run(crew_run_id, id)`
index in `src/store/sqlite/schema.ts`. Add `insertCrewActivity` /
`listCrewActivity` to the `Store` interface in `src/store/store.ts`. Implement
in `src/store/sqlite/sqlite-store.ts` (`CrewActivityRow`, `toCrewActivity`,
parameterized insert, `SELECT ... ORDER BY id ASC`) and `src/store/memory.ts`
(a `crewActivity: CrewActivityEvent[]` appended in order, filtered by run).
No changes to existing tables/reads (D-append). **Depends on:** T1

## T3 — engine: recordActivity helper + monotonic ULID ids · W1
In `src/services/crew.ts` add the private `recordActivity(run, e)` helper that
builds a `CrewActivityEvent` and calls `store.insertCrewActivity`, the
`nextActivityId = monotonicFactory()` id source (strictly increasing ULIDs so
same-millisecond entries still sort in insertion order — the
ULID monotonic-ordering decision), and the `shortTask` label helper for timeline
text. **Depends on:** T2

## T4 — engine: record each transition (deterministic side effect) · W1, D-engine
Call `recordActivity` from every meaningful transition in
`src/services/crew.ts`, matching the taxonomy in T1: `run_started` (+ brief) in
`start`; `member_joined` in `spawnMember`; `plan_submitted` (+ bulleted task
list) in `submitPlan`; `task_claimed` (+ description) in `claimTask`;
`task_completed`/`task_failed` keyed off the reported outcome in `reportOutcome`;
`review` (decision + verdict phrase + feedback) in `submitReview`; `guidance` in
`steer`; `run_paused`/`run_resumed`/`run_cancelled` in `pause`/`resume`/`cancel`;
`member_dead` in the dead-member reaper; `run_complete` (system) at run
completion. Engine records it, not agents (D-engine). **Depends on:** T3

## T5 — engine: listActivity read + HTTP route · W1
Add `CrewService.listActivity(caller, runId)` (tenant-scoped `requireRun` →
`store.listCrewActivity`) in `src/services/crew.ts`, and the
`GET /crew/runs/:id/activity` route in `src/http/routes/crew.ts` returning the
`CrewActivityEvent[]` in chronological order. **Depends on:** T4

## T6 — plugin bridge: ActivityItem + getActivity RPC · W2
In `bb-plugin-postbox/server.ts` add the `ActivityItem` type mirroring
`CrewActivityEvent` and the `getActivity({ runId })` RPC that fetches
`/crew/runs/:id/activity`. **Depends on:** T5

## T7 — plugin: Conversation view (chat bubbles) · W2
In `bb-plugin-postbox/app.tsx` add `roleMeta` (role → label/initial/accent),
`shortTime`, the `ChatBubble` component (operator right-aligned, system centered
pill, expandable `detail`), and the `Conversation` component that polls
`getActivity` via the existing `usePoll` and auto-scrolls to the newest entry.
Lead the run detail with it. **Depends on:** T6

## T8 — plugin: click an agent → open its bb thread · W3
In `bb-plugin-postbox/app.tsx` `RunDetailView`, resolve an author actorId to its
`member.bbThreadId` (`threadFor`) and add an `openThread` callback using
`useBbNavigate().toThread(threadId, { split: true })`; wire chat authors and
member rows to it, leaving system/thread-less authors non-clickable.
**Depends on:** T7

## T9 — tests: ordered timeline + HTTP · W1, Acceptance
Add `tests/integration/crew.activity.test.ts`: drive start → plan → claim →
completed → review through the services and assert the feed's kinds are ordered,
entries carry who + a readable sentence + detail (plan list, claimed task+actor,
review decision+feedback), and planner+worker+reviewer each recorded a
`member_joined`; plus a `GET /v1/crew/runs/:id/activity` HTTP check (200,
first kind `run_started`, a `member_joined` present). **Depends on:** T4, T5

## T10 — ANALYZE / VERIFY · Acceptance
Check spec↔plan↔tasks↔code consistency (every "What we built" item and both
Decisions implemented, no scope creep into 002 state/reads), confirm the feed
ends in a `run_complete` note via the fake spawner, and run all green:
`npm run build`, `npm test`, `npm run lint`, and
`cd bb-plugin-postbox && npx tsc --noEmit`. **Depends on:** T1–T9
