# Ordinary advisor execution amendment (r4)

Base: P1 commit 314a1bd885bf7ed519e924ee231e9305b5cf0963.
User decision: "let's use ordinary agents here and think about isolation later".
This supersedes the enforced-read-only admission requirement. Ordinary SDK agents
are supported without enforcement or upstream-vendor attestation prerequisites.

## Boundary and dispatch destination

Fresh ordinary BB threads receive the analysis-only instruction and self-contained
problem packet. They retain normal capabilities, tools, permissions and workspace
access; peer isolation, filesystem exclusion and compliance are NOT enforced.
Request no bypass/full permission, fork no history, grant no crew member, SHIP,
retry, graph, publication or acceptance authority. Results say mode ordinary,
isolation not-enforced and upstreamIdentityVerified false. Family display grouping
never proves vendor independence. No peer essays are forwarded by this controller.

The embedded plugin privately injects an SDK0.6.132 adapter. Its operator-configured
consultationHostId setting identifies the SDK host whose filesystem hosts this
embedded engine. No inferred host from names/project/caller/environment metadata.
Without that setting, no ordinary adapter is injected: capability tells the operator
to configure the engine host binding and start returns501. This is explicit destination
configuration, not an enforced-isolation or vendor gate. External engines without
that bridge return501 for start; POSTBOX_SPAWNER=none disables it. This is adapter
absence, not an isolation gate. No SDK core edits,030 imports or live acceptance.
P1 preparation has its own immutable versions; its capability projection reflects
the current bridge even for legacy rows. Regenerate the ordinary prompt from the
stored request without rewriting the original preparation receipt.

start uses projectId AND environmentId. Native resolves its calling thread with
SDK get, rejects supplied project/environment mismatches, and supplies that exact
context. HTTP/MCP/CLI require explicit context; multi-mode stdio still refuses
unverified owner labels. SDK environments.get must show environment.hostId equals the configured engine
hostId BEFORE path/catalog checks, environment belongs to the project, and
realpath(environment.path) equals realpath(prepared repoPath).
Recheck immediately before admission/dispatch. New preparations with a configured runtime privately retain
canonicalRepoPath AND engineHostId; legacy/unbound rows establish both from this
operator configuration on first start with a diagnostic. A changed configured host
rejects the captured binding. Caller-supplied host assertions never override it.
Resolve providers/catalog on this environment and spawn using environment reuse,
never an implicit default worktree. A changed path/project/environment rejects
before model input. Same ID means preparation ID and execution ID in every op.

## Operations and roster

- start {id,projectId?,environmentId?,key?,maxPasses?}: defaults key start:<id>,
  maxPasses2, range1..3. Own preparation first, replay before option/config reads.
  Changed keyed envelope conflicts. Named profiles win in order, max4; unknown
  routing is a warning, explicitly unavailable provider excludes with diagnostic.
  All named seats unavailable is INVALID_BODY with zero dispatch, no default
  substitution. With no named profiles use actual nullable BB project defaults;
  if absent, return INVALID_BODY asking for an explicit profile. Do not fabricate
  pins. Prefer supported high/xhigh/max effort from the target catalog, otherwise
  actual configured/default effort with a warning. Unknown vendor is no gate.
- progress {id}: one finite snapshot, coalesced in process; no busy polling.
- challenge {id,key,expectedRevision,claims,reason,sources}: only when every seat
  answered validly, within max passes/deadline; <=5 anonymized disputed claims,
  identical problem-level followup to same threads, no peer transcripts.
- finish {id,key,expectedRevision,synthesis}: coordinator-supplied strict synthesis,
  beside actual host thread observations. Partial settled results may finish with
  explicit degraded warnings. Unknown/in-flight work prevents finish. Zero answers
  with all safely failed/not-started seats becomes failed, not a synthesis success.
- stop {id,key,expectedRevision,reason}: durable stop intent before SDK work. Stop
  known authentic managed IDs only. No terminal claim while a dispatch may arrive.
- reconcile {id,key,expectedRevision,seatKey,threadId,reason}: audit-only candidate
  assertion (max1 per seat); controlGranted:false. It NEVER reads, sends to, stops
  or binds the proposed thread. Project/origin/writable nonce metadata cannot
  establish ownership. Only authentic response to this controller's spawn binds
  control, with atomic global thread-ID uniqueness. Conflicts remain uncertain.
  Recovery of a lost response after restart requires future host support/admin
  work; this API does not manufacture authority from an owner's assertion.

Exact keyed replay returns current view BEFORE stale revision/deadline checks,
without resending anything. Same key/changed payload conflicts. Max15 non-stop
receipts, reserving the final slot for the one stop intent; progress needs no key.
Admission atomically checks prepared state (cancelled rejects), owner1 nonterminal
execution, global8 managed-seat slots. Cancel and start share the same store
transaction: cancel first prevents start; start first makes cancel conflict until
execution terminal. P1 cancel stays synchronous and never pretends threads stopped.

## Durable intent ledger and interruption

Execution states running, awaiting_mediator, stopping, uncertain, completed,
stopped, failed. Seat states pending, dispatching, running, answered, failed,
uncertain, stopped, not_started. Separate private per-seat/per-pass intent:
{id,kind:spawn|send,phase:reserved|dispatching|acknowledged|unknown|not_started,
queueId:null|string}. At most12 intents. Store dispatching BEFORE SDK invocation;
reserved after reopen is provably unsent -> not_started (never auto-launch).
Dispatching at interruption/reopen -> unknown; preserve capacity. Reopen performs
no native launch/resend. Slots release only at terminal safe settlement. Disposing
fences late store writes/new dispatch, marks unsent intents not_started and
in-flight ones unknown, detaches ordinary threads; it does not claim stopped.

send uses queue-if-active, never steer. Persist authentic sent/queued result and
exact queue row ID; no automatic retries. Timeout/rejection of unabortable
spawn/send is unknown (even a transport error can follow host acceptance). An idle
thread and empty queue DO NOT settle a still-unknown send. Across restart missing
authentic acknowledgement remains uncertain with capacity held, even indefinitely.
Live late acknowledgement may resolve its exact intent; apply pending stop AFTER
that acknowledgement, not an earlier idle observation. For a known queued result,
delete ONLY its exact owned queuedMessageId, then stop/inspect; failed/404 deletion
is not proof the message never ran. A successful later stop plus settled snapshot
after acknowledgement may settle admitted work. Never delete other queue rows.
Unknown spawn without authentic ID grants no control. Known late spawn results
bind only if globally unique, then pending stop applies. No speculative adoption.

Async facts compare execution/pass/seat/intent generation before commit; progress
also compares captured revision. Stale observations cannot overwrite stop or consume
new tokens. Replay never launches a missing fan-out seat. Every dispatch checks
open-controller, durable stop flag and deadline immediately before native call.
Default deadline30min is a controller action deadline, NOT an OS wallclock kill:
progress/commands after expiry request stop; no new challenge/dispatch. SDK calls
wait10s, resolve/read5s; no dispatch retry. All I/O outside synchronous transactions.

## Observation and resource bounds

Each seat/pass gets one random reply token; envelope exactly {token,analysis}.
Pass1 uses Pass1Schema, later passes FollowupSchema, each challenge ID covered once
with no extras before token consumption. Reject malformed, stale, oversized replies
and host error even if old JSON exists. Collect only settled get -> output -> get
with equal updatedAt/project/environment/provider and matching current intent,
pass/token/revision. Settled means idle (or error for stopping), runtime idle/error,
zero queue/background agents. A waiting/pending host is not settled. Ordinary
users can still send future turns; this is only SDK-observed settlement.

Requested pins are preserved separately. providerId is host-reported adapter, NOT
upstream vendor. Per-answer model/reasoning remain null absent served-turn proof.
reportedSettings.source is sdk.thread-default-settings, not served routing; actual
thread defaults may change and are reobserved per accepted answer. History preserves
those observations, rather than copying latest thread settings onto older answers.

SDK output returns a whole nullable string with no byte-window; acceptance limits
DO NOT bound host/SDK allocation. Use supported AbortSignal on reads. Count each
outstanding read until its underlying promise really settles even after timeout;
max one outstanding inspection per seat/global8, so progress cannot accumulate
unresolved calls. Unabortable mutations stay counted until settlement too.
Accepted answer<=16KiB; all current+past answers<=128KiB; history only prior passes,
not duplicate current answers. Profile JSON<=64KiB, synthesis<=16KiB, diagnostics
aggregate<=16KiB (32 items), error<=512 bytes, requests<=32KiB. Serialized execution
view must validate AND fit512KiB before storage/return; native streaming bound512KiB.
The bounded projection must remain retrievable at maximum sizes through HTTP,
MCP/native/CLI; rejected large SDK text remains in its host thread, not the ledger.

## Causal verification and implementation gates

Independent exact design SHIP before handlers/tests. Then RED -> GREEN with fake
SDK/providers only, both stores, real HTTP/MCP/native seams and private bundle:
equal path/project on different hosts (zero spawn), same-host exact environment reuse; workspace/project mismatch; both cancel/start orders; named/default/null/unavailable
rosters; blind same-thread passes/convergence/caps; queued stale output/host errors;
changed defaults; replay before stale revisions; per-pass coverage; partial fanout;
timeout -> stop idle -> late sent/queued, dispose/reopen and crash at reserve;
unknown send holds slots; two-store admission; globally conflicting authentic IDs;
audit-only two-owner reconciliation does zero SDK reads/control; stale progress;
expired challenge; capacity/receipt bounds including stop; unresolved read growth;
max-size wire responses. No crew/task/review mutations or automatic cleanup.

Only OpenAI DEVELOPMENT/REVIEW agents; no real provider/runtime acceptance. Full
lint/types/tests/private packaging, exact-source independent SHIP, new commit over
314a1bd (no amend). Source/harness SDK0.6.132; private buildCLI0.6.157 distinction
remains recorded. Root alone handles rollout/GitHub/runtime. No030 imports.

## R5 corrective ownership and SDK accounting contract

Service construction never recovers or edits an execution. Private execution
records persist controller holder (nullable ID), generation and leaseUntilMs.
Admission owns generation1 for60s. On an explicit owner operation, keyed replay
comes first. The holder may renew while active without changing the public
revision. A second controller with an unexpired foreign holder may return owner
snapshots/replay but may not dispatch or change protocol state. New challenge,
finish and reconcile conflict before receipts. Owner-authorized stop INTENT is
always permitted: record its receipt/stopRequested atomically, return the durable
snapshot with unavailable/foreign-controller diagnostic, and do no native work
unless holding the current generation. This preserves cancellation and consistent
stop replay after bridge loss. Missing runtime never hides a durable owner record.

Explicit operations may atomically acquire a relinquished or expired lease,
increment generation and recover reserved intents as not_started, dispatching as
unknown. Expiry is NOT evidence dispatch never reached the host. Recovery never
resends or frees unknown capacity. Every asynchronous write and dispatch CAS
checks holder+generation+unexpired lease, in addition to pass/intent/revision.
Mark dispatching transactionally before native invocation; immediately recheck
ownership/stop/deadline before SDK mutation. Thus stealing a lease fences paused
old reservations, and an already possible native call remains unknown/reserved.
A late ACK from a fenced generation cannot resolve that uncertainty. Dispose
relinquishes only its exact holder/generation. No heartbeat/busy-poll loop or OS
liveness fiction. Genuine crash recovery occurs by expiry and explicit operation;
a healthy foreign lease is left intact. Tests must load distinct controller module
instances, not rely on process-local sets to establish exclusion.

Before followup send, read the current managed thread and verify its exact ID,
project/environment; then retain final ownership/stop/deadline checks. Revalidate
the saved environment's host/project/canonical path too. Destination mismatch or
unavailable thread yields zero sends. Native unsupported external/adapterless
start must refuse locally with501, never forward an unbound request to a possible
executor. Supported native start always verifies/injects actual calling context.

Only P1 provenance explicit/configured is a named roster; contrast planning
candidates do not displace an actual BB default when there is no requested/preset
roster. Named pins and order stay unchanged. The one default fallback may select
catalog high effort; its public roster.profile is the selected dispatch profile,
with the remembered default effort retained in a diagnostic if changed. No
served-turn identity is inferred.

Count each actual SDK read until the underlying promise settles, including failed
aggregate siblings and optional settings. Shared adapter read budget8; discovery
is sequential/bounded, never unbounded provider/model Promise.all. Abort supported
SDK reads. Failed project-default discovery does not prevent a usable named roster.
Thread settlement facts are independent of optional default settings; missing,
failed, empty or unrepresentable settings normalize to unknown. Optional settings
use a short bounded wait with separate pending limit (<=2) and abort request, while
remaining counted through actual settlement. They cannot exhaust all8 required
read slots or prevent already observed settlement merely by failing. This bounds
controller-managed SDK work, not ordinary agents' own tools. Wire limits unchanged.
