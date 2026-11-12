# Tasks: Crew member clarity

The crew graph has exactly three serial tasks; the independent design review must SHIP before implementation. These checklists describe the work within those tasks, not extra crew tasks.

## 1. Design documents only

- [x] Record the model, SDK contract, legacy limits, layout, regression cases and boundaries.
- [x] Obtain independent review of all artifacts and SHIP before task 2 (decision recorded below).

## 2. Shared model and components (after design SHIP)

- [ ] Write focused failing tests for identity (multiple roles, retired/replaced members, shuffled order, unknown/custom actors), runtime adapter (batched hidden/archived reads, failure/missing/stale and status mapping), assignment/history semantics, and overview/accessibility/navigation components. Record RED command and failure evidence.
- [ ] Implement the pure shared model, separately testable public-SDK runtime adapter and reusable components. Preserve current payload compatibility and make tests GREEN; record commands and outcomes.
- [ ] Run the worker's root build, full tests and lint, plus plugin TypeScript check; report actual outcomes.

## 3. App integration, docs and validation gate

- [x] Add failing integration regressions for shared feed/overview identities, live SDK reads, old response shape, details closed, hidden navigation, finished versus awaiting-review work and stale responses; implement and record RED/GREEN.
- [x] Integrate the always-visible bounded overview and shared activity poll; update plugin user documentation. Verify responsive and accessible behavior with component coverage.
- [x] Run Node 24 root `npm run build`, `npm test`, `npm run lint`; plugin `npx tsc --noEmit`; in-memory app and server bundle checks. Record actual commands, test count and results here; no dependency installs, production bundles, engine reload or deployment. Operator handles live panel verification.

### Design-task baseline checks

Node 24: root `npm run build` and `npm run lint` passed; plugin `npx tsc --noEmit` passed. The first full `npm test` run, concurrent with all three checks, had two lifecycle failures (one 5-second timeout and one empty historical preview). A standalone rerun passed all 55 files and 321 tests. No production files were changed by this task. Independent review was pending at this point.

### Independent review and resolution required

Reviewer feedback (attempt 0):

> FR-002: The proposed full-ULID tie-break does not guarantee either creation order or stable existing ordinals when two same-role members are created in the same millisecond. IDs use non-monotonic ulid() (src/domain/ids.ts); a later replacement can sort before an earlier member and renumber it, contradicting data-model.md's promise that later replacements must not renumber existing ordinals. The artifacts correctly disclose inability to recover exact same-millisecond creation order from the legacy response, but do not resolve the resulting acceptance-criteria conflict. Investigate all evidence actually available in the old getRun/getActivity payloads and specify a stable approach that meets FR-002; if the constraints make it impossible, explicitly surface that blocker to the operator for a specification decision rather than claiming compliance. Add a regression scenario where a later same-millisecond ID sorts before an earlier ID. Other design coverage addresses FR-001 and FR-003–FR-006, and the public SDK list filters match installed declarations. Independent Node 24 checks passed: npm test (55 files, 321 tests), npm run build, npm run lint, and plugin npx tsc --noEmit. No production changes reviewed in this task.

Investigation and the required regression are documented in [data-model.md](data-model.md). Operator clarification: readable consistent member numbers are required rather than provable within-millisecond insertion order; use best available legacy join/creation evidence, deterministic ties, and a simple current-view identity registry retaining allocated ordinals as members appear. A first-view same-time tie may be deterministic. Root will clarify FR-002; no backend migration, new RPC, or distributed identity infrastructure. Independent review was required before implementation.

Attempt 1 checks: Node 24 build and plugin TypeScript passed; `npm test` passed 55 files / 321 tests. `npm run lint` failed Prettier on operator-owned `.operator/panel-rpc.test.ts`, `.operator/panel-rpc.ts`, and `.operator/vitest.config.ts`; these files were not modified by the worker.

Current run design verification: with Node 24 PATH, root `npm run build`, `npm test` (55 files / 321 tests), `npm run lint`, and plugin `npx tsc --noEmit` all passed sequentially. The revised spec now explicitly permits deterministic first-view equal-time ties and retained current-view ordinals. Independent review was pending at this point.

### Model and component evidence

Node 24 focused RED: `npx vitest run tests/unit/member-clarity.test.ts` failed because the new shared model module did not yet exist. GREEN: the same command passed 8 tests covering retained and deterministic identities, replacement/custom/unknown members, claimed work and timestamped history, 200-ID hidden/archived SDK reads, partial failure, native active plus queued work, background counts, and bounded overview rendering. The adapter uses an SDK-derived row projection and the SDK's bare array response. Integration must guard obsolete and overlapping reads and replace failed observations with unknown.

Node 24 root `npm run build` passed. The first full `npm test` hit the previously observed lifecycle timeout and historical preview failures (327 passed, 2 failed); isolated `npx vitest run tests/integration/crew-organizer.lifecycle.test.ts` then passed all 3, and a full rerun passed 56 files / 329 tests. `npm run lint` and plugin `npx tsc --noEmit` passed. No engine reload or deployment was performed.

### Current run independent design review

Decision: **SHIP**. The crew advanced the dependent model task after independent review of the revised spec and artifacts. The preceding reviewer feedback, investigation, operator clarification, and design verification evidence are recorded above; the current crew status does not expose the SHIP review text itself. The operator relayed the subsequent model review feedback: terminal membership must be displayed independently of native runtime, and status precedence regressions must cover error, queued, idle, provisioning/starting, stopping, missing and failed observations; integration must exercise obsolete/stale polling and failed observations.

Model review correction RED: `npx vitest run tests/unit/member-clarity.test.ts` failed because terminal membership was not displayed alongside native runtime. GREEN: the same command passed 10 tests after adding the separate membership badge and runtime precedence table. Integration remains responsible for stale/obsolete polling and failed observation regressions.

Model review correction validation: with Node 24 PATH, root `npm run build`, full `npm test` (56 files / 331 tests), `npm run lint`, and plugin `npx tsc --noEmit` all passed sequentially.

### Integration and final validation evidence

Node 24 integration RED: `npx vitest run tests/unit/member-integration.test.ts` failed while the poll controller was absent. GREEN: 3 tests passed after integration, covering a stopped/obsolete read, overlap prevention, failed read handling, explicit review evidence, legacy-shaped tasks, hidden thread reads and split navigation with shared identities. The run view shares the activity poll and identity registry among the overview, feed and task assignees; failed activity reads are visible and failed native observations become unknown.

Node 24 `npm run build` passed. The first full `npm test` had the previously observed lifecycle timeout and historical preview failure, plus an authorization test timeout and late rejection under load (331 passed, 3 failed). A standalone full `npm test` rerun passed 57 files / 334 tests; `npm run lint` and plugin `npx tsc --noEmit` passed. In-memory esbuild checks with `bundle: true`, `write: false`, and external packages passed for app (66,302 bytes) and server (2,132,425 bytes); no output bundles were written. Operator retains live panel verification and deployment.

After operator feedback, the focused component regression first failed on terminal wording and then passed alongside the stale crew-data warning. Final Node 24 validation after those changes: root `npm run build`, `npm test` (57 files / 334 tests), `npm run lint`, and plugin `npx tsc --noEmit` all passed. Final in-memory esbuild `write: false` checks passed: app 66,136 bytes, server 2,132,373 bytes.

### Integration review correction

The reviewer requested real run-view wiring coverage and a visible indication when retained activity becomes stale. The first run-view test failed while the view could not be loaded through the test alias; after exposing the actual view and configuring the plugin alias, the controlled hook host exercises the real run-view component tree with RPC and SDK promises. It verifies legacy payloads, overview with details closed, shared worker labels across overview/feed/tasks, hidden split navigation, explicit awaiting-review versus completed work, failed native reads, retained history with its failure warning, and an obsolete SDK read after a run switch. The roster's responsive grid and bounded scroll classes are asserted; the operator is verifying actual live dimensions. An empty retained history also shows the connection error rather than claiming no activity. Operator layout feedback changed the minimum grid track to 12rem and the cap to `min(38vh,18rem)`.

Final Node 24 correction gates after the layout change: root `npm run build`, full `npm test` (58 files / 335 tests), `npm run lint`, and plugin `npx tsc --noEmit` passed. In-memory esbuild `write: false` app and server checks passed (66,408 and 2,132,373 bytes respectively). No live engine reload, deployment, or production bundle was performed by the worker.
