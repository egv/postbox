# Verification quickstart

Historical correction: verify the catalog and audit contract receives design review SHIP, then record focused RED failures before implementation and subsequent GREEN results here. Use isolated fixtures only; the extracted production catalog and databases are not test inputs.

Use `PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH` for every command. Do not install/rebuild dependencies, access production DB, or mutate real threads. Each regression is added and run alone first; record the actual command and failure proving the intended behavior is missing, fix setup failures before implementation, then implement and run green.

1. In isolated tests, reconcile two runs in one environment; verify per-run parent, role/task titles, task change, generic adoption and repeated no-op. Rename/reparent manually, restart and verify preservation. Test malformed metadata and foreign IDs.
2. Preview mixed terminal and active runs without any mutation; apply after changing a candidate to active. Exercise queue, interaction, background, pin, environment and complete cascade hazards, missing root and partial SDK failure. Confirm retry and actual SDK response semantics.
3. Deliver events before member linkage, after actual idle, and across restart; verify eventual reconciliation and disposal. Exercise panel and noninteractive typed results with bounded output.
4. Run `npm run build`, `npm test`, `npm run lint`, plugin `npx tsc --noEmit`, root typecheck and build gates as defined by package scripts. Do not overlap lint and Vitest. Verify no regressions to 015/017/018 and report exact results.

## Policy test evidence (2026-11-11)

- `npx vitest run tests/unit/crew-organizer.test.ts`: initial two tests failed with `not implemented` for reconcile and preview; after policy implementation both passed. The long-brief regression failed because the title omitted `worker`; after reserving title space it passed. The organized pinned-child assertion passed against the existing conservative policy.
- `npx vitest run tests/unit/crew-organizer-sdk.test.ts`: archived-owner closure regression failed with `expected [] to include 'side'`; after querying archived and active hidden-inclusive pages it passed. Registration regression failed with `registerCrewThreadOrganizer is not a function`; after implementing registration it passed. Additional recovery, foreign identity and refresh tests were added after initial policy implementation and passed on their first run; they do not have independent RED evidence.
- Native adapter activity regressions for `activeBackgroundCommandCount`, `activePlanModeCount` and `activeWorkflowCount` each failed with `expected null not to be null` before list-row checks, and passed after implementation.

## Resumed policy verification (2026-11-11)

- `npx vitest run tests/unit/crew-organizer.test.ts tests/unit/crew-organizer-sdk.test.ts`: before the fixes, four new cases failed for the intended behaviors: stale completed task title, target becoming active during cascade inspection, membership changing during inspection, and queued work running after disposal. After the fixes all 16 tests passed.
- `npm run build` passed; `npm test` passed 264 tests in 51 files. `npm run lint` initially failed on formatting in the two new test files; after formatting those files, lint passed. `(cd bb-plugin-postbox && npx tsc --noEmit)` passed. These checks were sequential and used the specified Node 24 PATH.

## Review follow-up evidence (2026-11-11)

- `npx vitest run tests/unit/crew-organizer.test.ts tests/unit/crew-organizer-sdk.test.ts`: three new tests initially failed for the intended missing behaviors: manual fields resumed management when restored to their old values; a foreign child attached during final safety inspection was archived; automatic partial errors were not logged. After fixes, all three passed.
- Added independent tests for idempotency, missing coordinator, bounded pure preview, partial archive failure/retry, native archive failure response, and pinned, active, queued, interaction, managed and unknown-environment safety. Those behaviors already existed and these cases passed on their first run; they have no independent RED evidence. Previously noted first-green cases retain that same limitation.
- `npm run build` passed; `npm test` passed 277 tests in 51 files; plugin `npx tsc --noEmit` passed. `npm run lint` initially flagged formatting in the newly present operator bridge; after reserving and formatting that file, lint passed. No bridge behavior was changed.

## Final cascade timing review (2026-11-11)

- `npx vitest run tests/unit/crew-organizer.test.ts`: four cases changing target activity, pin, run state or membership during the second cascade inspection all failed before the fix (`expected 1 to be null`) and passed afterward. The final safety and run/membership reads now follow that inspection; the refreshed cascade remains checked.
- The SDK exposes separate inspection and archive operations, not an atomic conditional archive. State or descendants can still change between the last reads and the archive call; eliminating that residual race requires an SDK-side atomic guard. No test or claim here treats those calls as atomic.
- `npm run build`, `npm test` (281 tests, 51 files), `npm run lint`, and plugin `npx tsc --noEmit` all passed sequentially with the specified Node PATH. Earlier documented first-green evidence limitations remain.

- Operator's initial-custom-title hypothesis was confirmed RED: after a restart a custom coordinator title changed to the legacy generic value was overwritten. Persisting initial management metadata fixed the regression (GREEN). The metadata-finalization failure test was adjusted to inject its failure after an actual update; its first revised run failed because the fixture injected four failures rather than one, then passed after limiting injection to one.
- Final checks after this additional fix: root build and all 282 tests passed; lint initially flagged formatting in the operator bridge package manifest, then passed after formatting only (reservation released); plugin `npx tsc --noEmit` passed.

## Lifecycle and returned policy follow-up (2026-11-11)

- `npx vitest run tests/integration/crew-organizer.lifecycle.test.ts tests/contract/crew-organizer.rpc.test.ts`: initial cases failed because `onActivity` and both RPC methods were absent; they passed after implementation. A fake SDK host case covering native event integration, early linkage, task title refresh, preview purity, unauthorized responses and idle-triggered cleanup was added after implementation and passed after correcting its test import path; it has no independent behavior RED evidence.
- `npx vitest run tests/unit/crew-organizer.test.ts tests/unit/crew-organizer-sdk.test.ts`: pending-parent recovery and five inconsistent newer SDK row cases all failed before the policy fixes and passed after them. Existing safety fixture rows were updated to include realistic status/runtime/pin fields so later assertions continue to exercise the intended branches.
- `npm run build:plugin-engine`, `npm run build`, `npm test` (291 tests, 53 files), `npm run lint`, and plugin `npx tsc --noEmit` passed sequentially using the specified Node PATH. Tests used fake SDK/engine state; no real threads or production database were accessed.

- Added the reviewer's full parent-finalization-failure scenario after the pending-intent fix. To check its sensitivity, temporarily restored the previous per-field recovery logic, ran `npx vitest run tests/unit/crew-organizer.test.ts -t 'keeps managing a parent'` and observed `expected undefined to be 'ap'`; restored the fixed implementation and the same test passed, including a subsequent coordinator change. This is a retrospective RED against the prior implementation, not a test written before the fix.
- After this regression, root build, all 292 tests, lint and plugin TypeScript check passed sequentially.

## External-engine early event review (2026-11-11)

- The fake-host test was changed to deliver `thread.created` before linkage, wait until its initial reconciliation completes, then link the member without another native event. Before the retry it failed (`expected 'postbox worker run' to contain 'Crew'`); after the bounded event-triggered retry it passed. Scheduler coalescing and disposal were tested afterward and passed on their first run.
- An exploratory activity-stream endpoint was briefly tested and then removed under the operator's explicit scope decision; no new external protocol is included. The external-engine limits and ten-second retry window are documented in the contract and installed README. Direct external changes after that window require another event or restart for organization; manual cleanup remains available.
- Regenerated the embedded engine bundle. After the final changes, root build, all 293 tests (53 files), lint, and plugin TypeScript check passed sequentially with the specified Node PATH.

## Panel and final acceptance verification (2026-11-11)

- `npx vitest run tests/contract/crew.panel.test.ts`: two new cleanup-action cases failed against the initial button without a handler and passed after wiring cleanup and result/error rendering.
- `npx vitest run tests/unit/crew-organizer-sdk.test.ts -t 'environment that changes'`: a changed environment between SDK reads initially returned safe (`expected null not to be null`); after the conservative mismatch check it passed.
- `npx vitest run tests/unit/crew-organizer.test.ts -t 'retains the last managed task'`: completed task context was dropped (`Crew a · worker 1` lacked `#456`); after retaining the last managed task title it passed across restart and the next claim superseded it.
- Final sequential checks: `npm run build:plugin-engine`, `npm run build`, `npm run typecheck`, `npm test` (297 tests in 53 files), `npm run lint`, and `(cd bb-plugin-postbox && npx tsc --noEmit)` passed. esbuild also bundled plugin server and app in memory with packages external. The actual `bb plugin build` command was not run because the project brief explicitly forbids all `bb plugin` commands; the operator must run that gate. Earlier missing independent RED evidence and the SDK's non-atomic archive boundary remain as recorded above.

## Operator verification and activation (2026-11-11)

- Final panel identification regression was observed RED, then GREEN. Worker final full checks passed 298 tests; reviewer independently passed the six panel tests, plugin TypeScript check and lint, following the earlier full-suite review. All four crew tasks received SHIP and the run finished.
- Operator ran the actual `bb plugin build /private/tmp/bbplugin-continuation/bb-plugin-postbox` successfully after the final panel changes. Both server and app artifacts were generated with SDK 0.6.132. This closes T016's remaining build gate.
- To preserve running FleetOS work, the integrated Postbox package was not reloaded. The operator bundled these same policy and SDK modules into a BB-managed `postbox-organizer` host, using public Postbox RPCs, the explicit `postbox` metadata namespace and the shared bounded early-event scheduler. Its TypeScript check and actual plugin build passed. This host is active with automatic organization enabled; remove it when deploying the integrated package to avoid duplicate controllers. The panel button is implemented in that prepared package, not in the currently loaded Postbox panel.
- Read-only live preview found 85 eligible backlog threads, zero errors and zero mutations. Organization updated 105 authoritative member threads. Cleanup archived 74, retained 11 temporarily active coordinators, then archived those 11 after fresh eligibility checks. No foreign thread was archived. Histories and crew records remain.
- Automatic cleanup subsequently archived all five threads of this implementation crew after its run completed and native threads settled, without another manual cleanup. At that snapshot 22 active members remained under three coordinators. The original embedded engine listener retained PID 16497 and port 49400 throughout activation.
- Detailed operation results, before/after inventories, review decisions and deployment provenance are stored under `/Users/egv/.bb/thread-storage/thr_akc86pichj/019-*`. Historical RED limitations and the non-atomic SDK boundary above remain explicit.

## Cleanup result review follow-up (2026-11-11)

- `npx vitest run tests/contract/crew.panel.test.ts -t 'identifies distinct'` initially failed because two pinned outcomes had no thread reference; after adding bounded thread IDs beside reasons, the test passed. The existing display still limits detail to ten entries and reports omitted results.
- The first root build flagged the test fixture's overly narrow `children` type; the assertion was corrected. Engine bundle build, root build/typecheck, all 298 tests (53 files), lint, plugin TypeScript check and in-memory server/app bundles then passed sequentially. The operator-only `bb plugin build` gate and earlier evidence limitations remain as documented above.

## Historical correction test evidence

On 2026-11-11, `npx vitest run tests/unit/crew-organizer-history.test.ts` first failed because the history module did not exist; the initial five tests passed after implementation. On review, the same command was RED again with two concrete failures: malformed catalog did not throw and four historical reads increased live detail reads from 2 to 10 (expected 2). After domain validation and per-inventory indexing, all six tests passed. See [history core evidence](history-core-evidence.md) for gates and freshness limits.

Review follow-up: `npx vitest run tests/unit/crew-organizer-history.test.ts` failed both archive-boundary cases (new live collision and live read failure still archived); after refreshing authority before mutation, all 8 tests passed. The inventory scan is reserved for mutation boundaries and `listRuns`, not ordinary historical reads.

The initial historical RED did not collect tests, so it does not establish pre-implementation behavior failures for every requirement. Later review regressions do have recorded behavior REDs. At 28 live runs and 69 historical members, cleanup of eligible members required 1,988 live detail reads; this one-time cost retains fresh authority checks. Archived and already-managed no-op passes now avoid per-member scans. See [history core evidence](history-core-evidence.md).

## Historical host integration evidence

- `npx vitest run tests/integration/crew-organizer.lifecycle.test.ts` was RED against the existing preview RPC with a valid catalog present: it returned `examined: 0` instead of `examined: 1` for the pinned historical member. After host wiring the same test passed.
- `npx vitest run tests/contract/crew-organizer.rpc.test.ts` was RED because `auditCrewThreadCoverage` was absent; it passed after adding its bounded typed contract. `npx vitest run tests/contract/crew.panel.test.ts` was RED because the preview button was absent; it passed after preview and coverage rendering were wired.
- The host test also checks an unmatched visible candidate, malformed catalog error, and normal missing-file behavior. The operator installs the trusted catalog beside plugin storage; no deployment, database access or native backfill was performed in this task.
- Parent notification follow-up: `npx vitest run tests/unit/crew-organizer-sdk.test.ts` was RED because archive did not disable parent notifications and proceeded when disabling would fail. After the SDK adapter update, all 24 focused tests passed; a failed or unapplied update prevents archive and the parent ID is not changed.
- Final integration gates after the notification change: Node 24 `npm run build`, `npm run typecheck`, `npm test` (54 files, 313 tests), `npm run lint`, plugin `npx tsc --noEmit`, and esbuild in-memory server/app bundles with external packages all passed. `bb plugin` commands, dependency installation and vendor regeneration were not run under the crew boundary. Independent review remains the crew review gate.

## Operator correction: full historical coverage

The earlier live inventory counted only members in the current embedded database.
Its "22 remaining" sidebar claim omitted 69 native threads from the original
`/Users/egv/dev/bbplugin/postbox.db`; it was not a complete sidebar inventory.

- Extracted an explicit read-only catalog of 19 real terminal crews and 69 native
  thread IDs with database path, SHA-256 and capture date. A synthetic-only test
  run containing four `fake-thread-*` identifiers was excluded and documented.
  The source database hash remains unchanged. No orchestration data was imported.
- Installed the validated catalog beside each plugin's own storage database.
  The shared source/policy preview found all 69 eligible, with zero errors and
  zero unmatched candidates. Disabled their ordinary parent notifications, then
  the shared cleanup archived all 69; no other threads were archived by that
  manual operation. The initiating user conversation remains visible.
- Added coverage audit to the active host and included coverage in manual preview
  and cleanup output. Unknown prefix candidates are reported and never adopted.
- All three correction tasks received SHIP. Independent review passed 313 tests,
  root build/typecheck, lint and plugin TypeScript checks. Operator ran actual
  `bb plugin build` for both integrated Postbox and the active host successfully.
- Re-enabled automatic handling with historical authority included. The five
  correction crew threads were then cleaned automatically. Final preview had
  zero eligible candidates, zero errors and zero unmatched visible Postbox-looking
  threads. Verified the expanded bbplugin project in a live browser: only its
  four user conversations remain. Saved the final screenshot and closed the
  browser session. The shared engine remains PID 16497 on port 49400.
- Evidence and corrected scope are recorded in thread-storage `020-*` artifacts;
  the earlier `019-*` operation records remain as historical snapshots, with the
  earlier summary marked superseded. Previous RED limitations remain explicit.
