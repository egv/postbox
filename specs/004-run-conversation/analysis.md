# Analysis 004 — Run Conversation (cross-artifact consistency gate)

Spec: [spec.md](./spec.md) · Plan: [plan.md](./plan.md) · Tasks: [tasks.md](./tasks.md)

Non-destructive consistency analysis of spec ↔ plan ↔ tasks ↔ **shipped code &
tests**. No implementation code, tests, or behavior were changed to produce this
report. The spec is narrative (no numbered FRs); it is analyzed against its three
**"What we built"** items (W1–W3), two **Decisions** (D-engine, D-append), and
its **Acceptance** bullets — the same labels plan.md/tasks.md use.

## Coverage table (requirement → code location → task → status)

| Req | Code location (verified) | Task | Status |
| --- | --- | --- | --- |
| **W1** Append-only timeline: `CrewActivityKind` (13 kinds) + `CrewActivityEvent` | `src/domain/types.ts:192` union (13 kinds 193–205), `:212` interface | T1 | ✅ |
| **W1** `crew_activity` table + run index | `src/store/sqlite/schema.ts:88` table, `:93` `ix_crew_activity_run(crew_run_id, id)` | T2 | ✅ |
| **W1** Store CRUD both backends | `src/store/store.ts:128,130`; `src/store/sqlite/sqlite-store.ts:856,875`; `src/store/memory.ts` `crewActivity[]` | T2 | ✅ |
| **W1** `recordActivity` helper + `shortTask` | `src/services/crew.ts:125` `recordActivity`, `:151` `shortTask` | T3 | ✅ |
| **W1** ULID monotonic ids | `src/services/crew.ts:21` `import { monotonicFactory }`, `:122` `nextActivityId = monotonicFactory()`, `:137` `id: this.nextActivityId()` | T3 | ✅ |
| **W1** Record every transition | `recordActivity` called at lines 201, 274, 319, 349, 417, 454, 466, 479, 498, 588, 706, 772 (run_started, member_joined, plan_submitted, task_claimed, task_completed/failed, review, guidance, pause/resume/cancel, member_dead, run_complete) | T4 | ✅ |
| **W1** `listActivity` + HTTP route | `src/services/crew.ts:525` `listActivity`; `src/http/routes/crew.ts:91` `GET /crew/runs/:id/activity` → `services.crew.listActivity` | T5 | ✅ |
| **W1** Chronological `ORDER BY id ASC` | `src/store/sqlite/sqlite-store.ts:878` `... ORDER BY id ASC` with the "id is a ULID" comment | T2,T5 | ✅ |
| **W2** Bridge `ActivityItem` + `getActivity` RPC | `bb-plugin-postbox/server.ts:49` type, `:94` contract, `:171` handler → `/crew/runs/:id/activity` | T6 | ✅ |
| **W2** Conversation view (role bubbles) | `bb-plugin-postbox/app.tsx:284` `roleMeta`, `:307` `ChatBubble`, `:380` `Conversation` (polls `getActivity` via `usePoll` `:393`) | T7 | ✅ |
| **W3** Click agent → bb thread | `bb-plugin-postbox/app.tsx:441` `nav.toThread(threadId, { split: true })`; `Conversation` mounted in `RunDetailView` `:516` | T8 | ✅ |
| **D-engine** Engine records, not agents | All entries are deterministic side effects inside `CrewService` transitions (above); no agent-posted chat path exists | T4 | ✅ |
| **D-append** Append-only, current-state untouched | `recordActivity` only calls `store.insertCrewActivity`; new table + new route, no existing table/read modified | T2,T4 | ✅ |
| **Acceptance** Ordered feed + HTTP test | `tests/integration/crew.activity.test.ts` present (drives start→plan→claim→completed→review, asserts order + HTTP 200) | T9 | ✅ |

## Consistency findings

- **Event taxonomy matches exactly.** The 13 `CrewActivityKind` members in
  `types.ts:193–205` are identical to the taxonomy table in plan.md and the T1
  list in tasks.md — no missing or extra kind.
- **Every documented transition has a real `recordActivity` call.** Twelve call
  sites were located in `src/services/crew.ts`; `task_completed`/`task_failed`
  share one site keyed off the reported outcome (`:349`), exactly as plan.md §
  "Data-model changes" states.
- **ULID-ordering decision is real, not aspirational.** A single
  `monotonicFactory()` instance backs the id (`:122`), and the only read orders by
  `id ASC` with an in-code comment matching the plan's rationale. No reliance on
  `created_at` resolution — consistent.
- **Append-only holds.** The route/service/store additions are all new surface;
  the SELECT touches only `crew_activity`. No 002 current-state read path was
  edited, matching D-append.
- **Plugin claims verified.** `ActivityItem`, `getActivity`, `roleMeta`,
  `ChatBubble`, `Conversation`, and `toThread(..., { split: true })` all exist at
  the cited locations. No file path in plan.md/tasks.md is missing.
- **No scope over-reach.** The feature adds only a table, a read route, an RPC,
  and plugin view code. Nothing in the task/member/run state machines was
  repurposed; the narrative is additive.
- **Spec-vs-reality nuance (not a defect).** The spec numbers "13 meaningful
  transitions" implicitly; the plan enumerates them as a table and the code
  confirms 13. Documentation and code agree.

## Verdict

**PASS.** All three "What we built" items, both Decisions, and the Acceptance
criteria are backed by shipped code and the integration test at the cited
locations. plan.md and tasks.md accurately describe what was built; every file
path referenced exists; no FR/requirement is left uncovered and no documented
claim is unbacked. No gaps.
