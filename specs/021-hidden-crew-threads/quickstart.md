# Validation quickstart

Use the prepared worktree and existing dependencies only. Prefix **every Node command** with `PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH`. Do not run real BB thread mutations, database access, plugin commands, installs/reloads or deployment. All integration exercises use isolated fakes.

1. Before each implementation slice, add tests against existing exported modules; run the focused Vitest files and record collected tests and the intended assertion failures. Implement and rerun to GREEN. Tests must cover authoritative live/historical membership including custom roles and excluded initiating threads; default/opt-out, no-op without per-member inventory refresh, authority changes, SDK response mismatch, retry and partial successes, role argv, setting toggles, startup/events/early retries/disposal, and manual title/parent edits.
2. Verify preview performs no updates; hidden direct reads, Postbox member navigation and crew tools/wakers work; hidden-inclusive terminal cleanup retains safety for foreign descendants, workspace, active/pinned/queued members and source errors. Exercise bounded result reporting.
3. Run sequentially from the repository root:

   ```sh
   PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH npm test
   PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH npm run lint
   PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH npm run build
   PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH npx tsc --noEmit -p bb-plugin-postbox/tsconfig.json
   ```

   Run the existing in-memory bundle verification for the engine and plugin without writing deployment artifacts; record the exact commands and results. Do not run the actual bb plugin build. Root build includes the root TypeScript check; run any separate configured typecheck as well.
4. After independent SHIP, the operator owns deployment and live UI verification: existing and future members disappear from the sidebar, remain accessible from Postbox, and toggling the preference reveals then hides them without interrupting work.

## Operator activation

- All three crew tasks received SHIP. Independent review passed 321 tests in 55
  files, lint, root build/typecheck, plugin TypeScript checks and in-memory bundles.
- Operator regenerated the engine bundle, then ran actual `bb plugin build` for
  both the integrated package and independent organizer. Both passed; the host
  wrapper TypeScript check also passed.
- Set 23 current authoritative crew threads to native hidden visibility without
  changing their execution or lifecycle. Activated the shared visibility policy
  in the existing host with `hideCrewThreads=true`, including live preference
  changes through the same serialized controller. The original Postbox engine
  remains running; its process was not restarted.
- Live verification found zero visible authoritative crew members while hidden
  members continued running. The user's conversations remained visible. Opening
  a worker by clicking its name in Postbox displayed its native conversation in
  a split pane, while its visibility remained hidden and it continued working.
- The prepared engine spawner uses native hidden creation for all roles. The
  older currently running engine is covered by authoritative startup/linkage
  and activity reconciliation in the active host. Its bounded early-event retry
  remains in place. Finished hidden members still pass through the same safe
  cleanup policy.
- Evidence, deployment hashes, current visibility checks and the access screenshot
  are stored under `/Users/egv/.bb/thread-storage/thr_akc86pichj/021-*`. The browser
  session used for verification was closed.
