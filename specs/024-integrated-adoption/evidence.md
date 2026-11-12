# Combined candidate evidence

This is offline candidate evidence, not engine deployment or Fleet OS adoption.
The pinned inputs are PR8 ed9393ec6339fef3f7deba20abf345fa473b9f1b and prepared
source snapshot aececd7624fda8e8633529ae418bccc9d37ec7ce373416e2598b26546595aabb.
Historical 254/335 component counts are not added or transferred to this result.

## Combined sequential gates

Node 24.1.0. Exact final counts, timings and exit codes are recorded with the
frozen revision in sequential-gates.json and its final-full-tests.log. The
required sequence is engine build, full tests, lint/formatter, root TypeScript,
plugin TypeScript, actual plugin build, packaged SDK host and diff check.
The runner verifies that its complete source inventory digest is unchanged
across all gates. Later evidence/progress documentation edits change no tested
code. Exact commands, exit codes, durations and source inventory are retained in
thread storage integration-024-20261112/sequential-gates.json and
tested-source-inventory.json.

Commands, in order:

1. npm run build:plugin-engine
2. npm test -- --reporter=dot
3. npm run lint
4. npm run build
5. (in bb-plugin-postbox) npx tsc --noEmit
6. bb plugin build /private/tmp/postbox-integration-024/bb-plugin-postbox
7. node --import tsx bb-plugin-postbox/tests/packaged-integration.mts
8. git diff --check

## Meaningful regression coverage

The inherited exact 20-node missing-prerequisite reproducer and both-store
concurrency/idempotency/authority/cycle/SHIP gates remain in the combined suite.
New causal regressions cover nested caught savepoint failure, outer rollback,
thenable continuations after rollback, FIFO/reentrant observers and actual SQLite
deferred-constraint commit failure. Retry replay, stale graph revision after
retry/territory, explicit old-attempt outcome/review, no manual owner-decision
bypass, paired envelope rejection and absolute reservation-key separation are
exercised on both stores.

Independent implementation review of the first frozen candidate 2fea697 found
three blockers despite its 430 passing tests. The accepted security-corrections
addendum closes them with operator authorization before retry replay, detached
MemoryStore read/write snapshots, and fail-closed native member tools when a
shared external bearer is configured. Credential-verified HTTP/MCP member calls
retain their own actor and role; headers cannot replace that actor. The configured
bearer on panel/start calls identifies its credential actor, not necessarily an
operator. Unsupported delegation is not implemented.

Organizer regressions cover awaited active work, queued rejection, failed tail,
concurrent disposal, disabled startup, epoch invalidation and fresh enabling.
The public SDK fake host exercises buffered settings during delayed get,
initialization failure/disposal, late engine completion, one-controller ownership
and the actual lifecycle hook's await ordering.

The actual compiled dist/server.js is loaded by packaged-integration.mts. It
uses a fake-service external HTTP fixture and an actual bundled engine with a
disposable terminal-only SQLite fixture. It proves exact RPC→HTTP retry payload,
409 retention, stale native review rejection, canonical metadata, disabled
startup and manual title preservation. A direct HTTP activity write reaches the
embedded activity subscription. Holding a native write proves the actual SDK
hook waits for the organizer before closing the embedded listener. SDK agents
spawned: zero. No live provider/engine/database is used.

## RED/GREEN accounting

Retained causal RED logs include missing/partial transaction and activity APIs,
nonawaitable organizer disposal, disabled preferences being ignored, loss of
retry envelope through MCP and recovery form, and native RPC trimming a payload
so an identical HTTP retry conflicted. A synthetic pre-015 database failed to
read without the preserved territory migration; it passes after correction.
The union initially rejected typed cleanup errors because its strict response
schema omitted status; that inherited seam now retains it.

Real browser RED observations exposed ancestor autoscroll hiding waits, inline
task details moving the mobile composer beyond the viewport, and request focus
skipping the reason field. Approved layout corrections and focused tests precede
GREEN browser verification. Diagnostic failures due to missing test headers,
wrong SDK settings fixture API and a mistaken guidance success status were test
setup corrections and are not represented as product RED evidence. The generic
OpenAPI-reference check passed on first execution and is verification only.

Final-review correction RED logs are retry-authority-red.log (six HTTP/MCP role
cases across both stores), reference-red.log and reference-binary-red.log
(Memory aliases, including shared buffers; corresponding SQLite cases pass), and
member-auth-red.log (native tools use a shared bearer instead of member identity).
The focused GREEN covers all three boundaries. The new reference tests exercise
both successful and rolled-back continuations, nested input/output/inbox aliases,
returned records and claimed tasks without additional revision changes.

## Visual boundary

The actual RunDetailView React source and final built CSS run in a browser with
synthetic SDK/RPC fixtures and a simulated host reset. Wide/mobile checks cover
all clipping ancestors, visible waits/header/composer, bounded activity and task
modes, reachable expanded evidence/recovery, hidden keyboard controls, correct
request focus, draft retention, exact retry envelope after revision-changing
polls, fresh conflicts and selected-run isolation. This does not prove native
host styling, navigation arbitration or deployed behavior.

## Preserved boundary and later gates

017 run-scoped reservation runtime/schema/tests are excluded, including its
extra upgrade test outside the original commit. Same canonical absolute physical
file keys still collide across crews; distinct worktrees' absolute keys coexist.
Relative-path reservation identity is not fixed; issue7 remains separate.

PR8/prepared snapshots, original checkout, installed artifacts and history
catalogs are checked against the pinned manifest without SQLite access. No
install/reload/restart/pause, settings/sidebar mutation, admission gate, backup
copy or real acceptance crew occurred. Existing OpenAI threads supplied the
MemoryStore correction and independent design/implementation reviews. Final
independent review is recorded separately against the frozen candidate
commit in its adoption manifest; these checks alone do not establish that verdict. Actual old-helper settlement, all-run
quiescence, owner/supervisor deployment window, production backup-based rehearsal,
real-agent constitution gate and real Fleet OS acceptance remain separately
coordinated gates. Optional expectedAttempt only establishes supplied attempt
identity; legacy unversioned callers retain their stated limitation.
