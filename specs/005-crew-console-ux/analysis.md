# Analysis 005 — Crew Console UX (cross-artifact consistency gate)

Spec: [spec.md](./spec.md) · Plan: [plan.md](./plan.md) · Tasks: [tasks.md](./tasks.md)

Non-destructive consistency analysis of spec ↔ plan ↔ tasks ↔ **shipped code &
tests** against FR-001..FR-006. No implementation code, tests, or behavior were
changed to produce this report.

## FR coverage table (FR → code location → task → status)

| FR | Code location (verified) | Task | Status |
| --- | --- | --- | --- |
| **FR-001** Human-readable run name on the summary | `src/contracts/crew.ts:126` `title: Type.String()`; `src/services/crew.ts:71` `deriveRunTitle`, `:64` `RUN_TITLE_MAX = 60`, `:536` `title: deriveRunTitle(run.brief, run.id)` in `listRuns`; test `tests/unit/crew-title.test.ts` | T1,T2,T3 | ✅ |
| **FR-002** Compact status dot + count | `bb-plugin-postbox/app.tsx:114` `StatusDot({ state })` (color-by-state), used in `RunRow` `:166`; `StateChip` retained for detail header | T4 | ✅ |
| **FR-003** Working/Finished grouping | `app.tsx:146` `WORKING_STATES` (planning/executing/reviewing/paused), `:149` `groupRuns` (split, `byNewest` sort, empty groups omitted), rendered `:184` | T5 | ✅ |
| **FR-004** Chat-first detail, icon controls | `app.tsx:198` `IconControl`; `RunDetailView` header cluster (back/pause/resume/cancel/details) `:462–491`; `Conversation` as primary surface | T6 | ✅ |
| **FR-005** Bottom composer = steer | `app.tsx:233` `Composer`, `:594` `onSend → rpc.call("steerRun", { runId, guidance })`; `:458` `terminal = TERMINAL.has(state)` disables; RPC `server.ts:98` → `POST /crew/runs/:id/guidance` `:180`; route `src/http/routes/crew.ts:115` → `crew.steer` | T7 | ✅ |
| **FR-006** Remove Inbox + RPCs | `app.tsx` grep for `Inbox` → NONE (view + tab deleted); `server.ts` grep `listActors`/`getInbox` → NONE (RPCs + types dropped); engine `/actors` retained `src/http/routes/actors.ts:8,18` | T8 | ✅ |

## Consistency findings

- **FR-001 derivation matches the plan exactly.** `deriveRunTitle`
  (`crew.ts:71`) takes the first non-empty trimmed line, falls back to
  `` `run ${runId.slice(-6)}` `` on an empty/whitespace brief, and truncates a
  long line via `slice(0, RUN_TITLE_MAX - 1).trimEnd() + '…'`. The unit test
  covers all five cases (first line, leading blanks+trim, length-60 truncation,
  exact-max passthrough, empty→`run <id-suffix>`) and passes the stated
  assertions. The `title` field is a required contract field, so the plugin
  `RunSummary` picks it up without a hand-written duplicate — as plan.md claims.
- **Minor wording nuance (not a defect).** plan.md says a truncated title is
  "exactly 60 chars wide." Because `slice(0, 59)` is `trimEnd()`-ed before the
  ellipsis, a first line whose 59th-char region ends in whitespace could yield a
  59-char result. The test only exercises a no-whitespace string (`'x'*100`), so
  the "exactly 60" phrasing is the typical case, not an invariant. This is a
  documentation nuance in the *prose*, not a code or contract inconsistency;
  behavior is correct and intended.
- **FR-002/FR-003 are pure presentation over `state`.** `StatusDot` and
  `groupRuns` read only `run.state`/`run.counts`/`run.createdAt` — no new engine
  data, matching the 005 non-goal "don't change the engine's activity model
  beyond adding `title`."
- **FR-005 reuses the existing steer path.** No new engine endpoint was added:
  `steerRun` posts to the pre-existing `POST /crew/runs/:id/guidance`
  (`crew.ts:115` → `crew.steer`), which already appends a `guidance` activity
  entry (004). The plan's "existing endpoint" claim holds; the composer-disable
  on `TERMINAL` is present (`app.tsx:458`).
- **FR-006 is a true deletion, not a hide.** Grep confirms zero `Inbox`
  references in `app.tsx` and zero `listActors`/`getInbox` in `server.ts`, while
  the engine `/actors` + `/actors/:id/inbox` routes remain in
  `src/http/routes/actors.ts` — exactly the "client-side surface retired, server
  endpoints retained" migration strategy the plan describes.
- **No scope over-reach.** The only engine change is the derived `title` field;
  everything else is plugin presentation. The 004 activity model is untouched.
- **File paths all resolve.** Every path cited in plan.md and tasks.md exists.

## Verdict

**PASS.** FR-001 through FR-006 are each implemented at the cited locations,
with FR-001 additionally covered by a passing unit test. plan.md and tasks.md
accurately describe the shipped design, the Inbox removal is verified complete,
and the steer composer wires to the existing guidance endpoint with no new
engine surface. The single "exactly 60 chars" phrasing is a harmless prose
nuance, not a gap. No blocking issues.
