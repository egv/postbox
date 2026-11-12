# Tasks: Hidden crew threads

The spec has one user story: members work in the background while Postbox provides access. The three crew assignments are serial: design review SHIP → shared policy/SDK/spawn → settings/lifecycle/access and full gates. The review gate is independent of implementation. Tasks below are implementation steps, not extra crew assignments. No parallel work is planned because one worker and shared files are required.

## Phase 1: Design and gate

- [ ] T001 Produce and independently review `specs/021-hidden-crew-threads/plan.md`, `research.md`, `data-model.md`, `contracts/visibility.md`, `tasks.md`, and `quickstart.md` before production changes.

## Phase 2: Shared policy and native spawn (US1)

Independent check: isolated authoritative members, including custom roles, get the desired visibility while non-members and old callers remain untouched; spawn argv is hidden for each role.

- [ ] T002 [US1] Add focused RED assertions in `tests/unit/crew-organizer.test.ts`, `tests/unit/crew-organizer-sdk.test.ts`, and `tests/unit/spawner-validation.test.ts`; execute and record actual assertion failures before implementation.
- [ ] T003 [US1] Implement optional `hidden | visible` policy and exported bridge types in `bb-plugin-postbox/crew-organizer.ts`, including fresh authority before writes, no-op efficiency, partial-success counts and retryable errors without metadata schema changes.
- [ ] T004 [US1] Implement visibility reads, visibility-only verified updates and registration wiring in `bb-plugin-postbox/crew-organizer-sdk.ts`; preserve hidden-inclusive safety and preview behavior.
- [ ] T005 [US1] Add `--visibility hidden` for all roles in `src/services/spawner.ts`; run the focused tests GREEN.

## Phase 3: Settings, lifecycle and access (US1)

Independent check: default true hides, false reveals after linkage, subsequent events and bounded recovery enforce policy, hidden member access and cleanup remain functional, and disposal prevents later work.

- [ ] T006 [US1] Add RED isolated settings, lifecycle, access, preview and cleanup tests in the existing `tests/unit/crew-organizer*.test.ts` and plugin integration fixtures; record intended assertion failures.
- [ ] T007 [US1] Wire global `hideCrewThreads` default true and settings changes into `bb-plugin-postbox/server.ts` and the reusable exported host interface; preserve event recovery and disposal.
- [ ] T008 [US1] Cover hidden direct reads, member navigation, crew tools/wakers, historical source errors and safe cleanup with isolated fixtures under `tests/`; run focused tests GREEN.
- [ ] T009 [US1] Document preference, manual visibility enforcement, member access and independent host default in `bb-plugin-postbox/README.md` and installed plugin guidance under `bb-plugin-postbox/skills/` as appropriate.

## Phase 4: Gates

- [ ] T010 Run sequential full tests then lint, root build/typecheck, plugin `tsc --noEmit`, and in-memory bundles per `specs/021-hidden-crew-threads/quickstart.md`; capture results and resolve failures.

Dependencies: T001 SHIP → T002–T005 → T006–T009 → T010. The complete single story is the MVP. Each RED must collect and fail a relevant assertion, not fail at import; preserve evidence in the crew outcome. The operator alone handles actual plugin build and live UI verification.
