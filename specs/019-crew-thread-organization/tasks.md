# Tasks: Crew thread organization

**Input**: [spec](spec.md), [plan](plan.md), [research](research.md), [model](data-model.md), [contract](contracts/organization.md)

Every regression must run RED for the intended missing behavior before its implementation. Record command and actual failure; repair test setup before writing production code. Do not commit. Design review must SHIP before production implementation. Reserve files before editing; serialize shared files. All commands use the Node 24 PATH in quickstart.

## Phase 1: Setup

- [x] T001 Review design and checklist in `specs/019-crew-thread-organization/` and confirm SHIP before code.

## Phase 2: Foundation

- [ ] T002 Define controller and public SDK adapter types only, with no adapter behavior, in `bb-plugin-postbox/crew-organizer.ts` and `bb-plugin-postbox/crew-organizer-sdk.ts`; result entries and counts are bounded with truncation count, metadata uses explicit `postbox` namespace.

## Phase 3: US1 — Understand a running crew (P1, MVP)

**Independent test**: Two simultaneous crews share an environment, have distinct coordinator roots and task-aware titles; later manual edits survive restart.

- [ ] T003 [US1] Add and run RED isolated organization regressions in `tests/unit/crew-organizer.test.ts` for two crews, role ordinals, task/issue changes, exact generic coordinator and worker title adoption, preservation of custom coordinator titles and existing parents, idempotency, missing coordinator and manual rename/reparent persistence.
- [ ] T004 [US1] Add and run RED adapter/identity regressions in `tests/unit/crew-organizer-sdk.test.ts` for malformed/mismatched metadata, foreign identity, and native update success followed by metadata finalization failure and retry; verify future task changes still update the field and attempted calls are not counted as completed effects.
- [x] T005 [US1] Implement authoritative per-run grouping and bounded deterministic titles in `bb-plugin-postbox/crew-organizer.ts`; preserve custom values and persist last successfully managed title/parent independently.
- [x] T006 [US1] Implement public SDK adapter in `bb-plugin-postbox/crew-organizer-sdk.ts`; validate identity, respect response success semantics, leave execution settings intact and disable parent notifications.

## Phase 4: US2 — Finished work leaves active sidebar (P1)

**Independent test**: A finished run cleans eligible idle/error members while active and unsafe work stays; repetition has no duplicate effects.

- [ ] T007 [US2] Add and run RED cleanup tests in `tests/unit/crew-organizer.test.ts` for mixed states, queues, background operations, interactions, pins, managed/unknown environments and missing root.
- [ ] T008 [US2] Add and run RED cascade and race tests in `tests/unit/crew-organizer-sdk.test.ts` for foreign/pinned/active descendants, skipped child blocking coordinator, preview/apply changes, SDK partial failures and retries.
- [x] T009 [US2] Implement pure preview and conservative refreshed apply in `bb-plugin-postbox/crew-organizer.ts` and `bb-plugin-postbox/crew-organizer-sdk.ts`; never unarchive, delete or unpin; count only actual successes.

## Phase 5: US3 — Recover after restart (P2)

**Independent test**: Start with existing mixed runs, reconcile twice, restart, manually rename and reconcile without losing the edit; missed/early events recover.

- [ ] T010 [US3] Add and run RED lifecycle tests in `tests/integration/crew-organizer.lifecycle.test.ts` covering startup, early and missed events, task change, actual BB idle, coalescing, errors and disposal.
- [x] T011 [US3] Register reusable controller and native event subscriptions in `bb-plugin-postbox/server.ts` and `bb-plugin-postbox/crew-organizer.ts`; use engine activity hook in `src/services/crew.ts` only if necessary, serialize work and catch errors.
- [ ] T012 [US3] Add and run RED typed preview/apply RPC tests in `tests/contract/crew.panel.test.ts` for bounded results, pure preview and noninteractive use.
- [x] T013 [US3] Expose shared policy through typed RPCs in `bb-plugin-postbox/server.ts`; preserve existing connection errors and explicit `postbox` namespace.

## Phase 6: Polish and verification

- [x] T014 Add and run RED panel action regression in `tests/contract/crew.panel.test.ts`, then implement cleanup action and readable result in `bb-plugin-postbox/app.tsx`.
- [x] T015 Document installed operation in `bb-plugin-postbox/README.md` and `bb-plugin-postbox/skills/postbox-crew/SKILL.md` without implementation details in product UI.
- [x] T016 Record real RED/GREEN evidence and run sequential full tests, lint, root build/typecheck, plugin `npx tsc --noEmit` and build gates in `specs/019-crew-thread-organization/quickstart.md`; preserve baseline and report limitations.

## Dependencies and execution

T001 gates all implementation; T002 defines types only and precedes US1; adapter behavior follows the T004 RED run. US1 supplies the shared adapter and policy; US2 builds cleanup on it; US3 integrates lifecycle and interfaces; polish follows. Test tasks precede their corresponding implementation and can be independent only when files do not overlap. This crew intentionally has one worker; no parallel writes or lint during Vitest. US1 is the independently testable MVP. No task is marked parallel because the planned controller and tests share files.

Tasks whose descriptions require independent RED evidence remain unchecked where the historical sequence did not provide it; see quickstart for actual evidence. The operator completed the actual `bb plugin build` gate after the crew's final review.

## Historical inventory correction

- [ ] T017 Review the corrective catalog and coverage design before implementation.
- [x] T018 Write and run focused RED tests for strict catalog validation, live precedence and errors, bounded coverage, and historical cleanup through the existing policy.
- [x] T019 Implement the reusable historical source and coverage boundary, then run focused and full gates; record actual evidence.
- [ ] T020 Integrate the source and audit into the host and installed documentation with independent review.
