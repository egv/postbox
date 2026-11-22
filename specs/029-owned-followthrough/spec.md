# Owned cross-crew follow-through

Base: 028 commit `1a4f2710899e0fe1fd8367f4023e6ef926ae0832`, independently
accepted offline. PR9–12 and the installed runtime remain unchanged. This is a
separate fix with its own commit, source review and later adoption gate.

## Incident and scope

In `thr_fv76vrtju4`, producer run `01M7ZTH3CBBR2YW6V34RVZNQXE` independently
SHIPPED Linux database-test portability. Its changes remained uncommitted because
writers correctly lacked publication authority. Consumer run
`01M7ZTH47DQFKA1R751QD9J3P7` parked #51 and blocked #54 awaiting the patch. The
supervisor knew the exact technical next step but stopped. It later published
PR118, transferred the patch and verified 14 scenarios/43 steps. This was an
unowned handoff, not evidence of a graph mutex or provider deadlock. Evidence was
read through the authenticated BB SDK, including the original tool outputs.

The fix gives that already authorized supervisor a durable obligation. It does
not give writers commit rights, perform Git operations, select product behavior,
or treat SHIP as proof that another checkout contains the change.

## P1 — Wake the owner until follow-through has an explicit disposition

FR1. Embedded native `postbox_start_crew` retains its trusted SDK calling-thread
origin. Default is supervised when the embedded host has trusted native context;
an explicit opt-out permits an ordinary launch.
CLI argv, public from-thread body and successful repo resolution alone cannot
assert this origin. A crew-member thread cannot register itself as the operator.
Pinned SDK 0.6.132 `PluginAgentToolContext.threadId` and `.projectId` are per-call
native context. Its `PluginCliContext.threadId` is only optional forwarded
context, not an attestation. CLI supervision is unsupported at this pin.
Ordinary UI/CLI/external/standalone launches remain unbound unless a verified local
host bridge is available; explicit supervision in an unsupported context fails
before any run/actor/file writes, and automatic mode clearly reports unbound.

Both starters accept supervision auto|required|off (default auto). Native auto
binds only with a supported private issuer; otherwise it clearly launches
unbound. CLI auto clearly launches unbound, required fails before engine
mutation, off never binds. Supplied invalid/expired proof fails even in auto;
it cannot silently fall back to unbound. Plain HTTP/MCP auto without verified
host origin is unbound; required refuses it.

FR2. Bind tenant, operator actor and actual SDK thread using a private embedded
origin authority. Proofs are minted only in process from native SDK context,
short-lived (at most 60 seconds), bound to actor+thread, signed with an ephemeral
engine key, never persisted/logged/returned to the model. Caller must match the
verified projection and remain a non-member operator; the thread must not map
to a crew member. Only local embedded mode can issue/accept automatic native
origin proofs. External bearer/multi mode must not substitute a shared actor or
trust an actor/thread header. No core SDK addition or new credential is created.
The local actor is `postbox-supervisor:<threadId>` in tenant default; proof binds
that actor, tenant, native project/thread and expiry. Only native execute calls
the private embedded issuer, not CLI/UI/public RPC. REST proof is a dedicated
redacted auth header; MCP proof is trusted server AuthContext, never tool input.
Native schemas/results have no raw proof or user-selectable origin.
Fresh proof is verified after filesystem/resolver awaits and inside the final
start/receipt transaction. A restart requires a fresh host-issued proof.

FR3. Atomically with SHIP or a failed/blocked task outcome, origin-bound runs
append a follow-up keyed by exact run/task/attempt and triggering review/blocker.
It includes source facts, evidence references and an actionable next duty, not
an inferred consumer. It survives crew DONE/paused and plugin/engine restart.
Queries and wakes do not close it. The owner must assess publication, consumer
availability and continuation under the existing authorization instead of
merely reporting a known technical next step or requesting reapproval.

FR4. After commit, deliver one idempotent bus event to the bound origin actor and wake
its actual BB thread. A serialized maintenance pass rechecks unresolved duties,
including completed/paused runs, at startup and a bounded interval (at least
60 seconds), one page every 60 seconds, at most 100 origins per page and a
persisted cursor/fixed upper-bound snapshot per finite cycle. New origins join
the next cycle; failures cannot reset the cursor. Whole-cycle latency scales
with finite cycle size, not a universal 60-second SLA. Failed/lost
wakes are retried without duplicate records/messages. Wake success is not proof
of reading. Teardown stops new passes and fences all late store access. The
normal bus acknowledgment is distinct from an authorized duty disposition.
Bus notices are actor-scoped, not thread-private, and contain only event/run/task
IDs; full duties remain proof/origin gated. Native wake uses pinned
`bb.sdk.threads.send({threadId,mode:'auto',input:[{type:'text',text:...}]})`,
privately injected during embedded start and stopped through existing
`bb.onDispose` lifecycle. SDK sends have no promised dedupe: a lost response may
cause repeated wakes. Promise one durable notice, not exactly-once turns.
Coalesce one in-flight send per origin and one attempt per page/tick. Late send
callbacks cannot touch a closed store. Operational cursor metadata may be
mutable/bounded; it never grants authority or replaces append-only duty truth.

FR5. The originating operator can record handled/not_required/escalated
dispositions with a concrete reason and evidence. They are current-origin,
version checked and idempotent. Every disposition is forbidden while its duty
has an active handoff. A link references exact source SHIP duty ID/version and
creates a separate handoff duty even if the old SHIP duty was already handled.
Continued or explicitly cancelled closes that handoff duty; escalated retains
a visible needs_owner obligation. Producer duty cannot be handled while any
linked handoff remains unfinished.

## P2 — Track the actual publication → verification → continuation handoff

FR6. The owner explicitly links an exact producer task/attempt/current SHIP review
to a parked consumer task/attempt. Both runs must belong to that verified tenant
and origin. Never infer links from prose, labels or similar descriptions. Require
current source/consumer revisions, no active claim, no competing unresolved
coordination and one active handoff per consumer attempt. Initial scope is a
needs_human task with released claim, not an unresolved 028 cap-recovery request.
Unknown native dispatch, terminal/cancelled consumer, or changed source review
refuses admission without effects. Existing old/unbound crews are not adopted.

FR7. V1 chooses one artifact identity: SHA256 patchDigest and a 40-hex reviewed
baseCommit. The link pins repository/worktree identities and review/evidence
references, supplied and verified by
the authorized Git owner. Content and actual workspace evidence are **operator
attestations**; Postbox validates their exact binding, not Git or process truth.
It must never describe these receipts as independent server verification.

FR8. Handoff stages are open → published → verified → continued. Publication
requires the owner to publish the reviewed artifact and record its commit plus
mapping to the pinned artifact. Verification requires applying that artifact in
the named consumer workspace, referencing the exact publication receipt ID and
published commit, recording that workspace, checked consumerCommit, passing
check/evidence receipts and nonblank continuation guidance. Each forward transition rechecks current source SHIP, consumer
identity/attempt, origin authority, artifact identity and version in one atomic
boundary. SHIP alone, or mere existence of a commit/branch, cannot advance a gate.

FR9. Only verified handoff may continue its consumer. All current dependencies
must have current-attempt SHIP so the resulting task is ready, not blocked.
One revision-checked,
idempotent operation atomically retries the exact parked task using the existing
operator retry invariants, increments attempt, preserves source/graph/accepted
siblings/reviews, and resumes the same run only if its pause was automatic for
needs_human. Automatic resume also refuses other parked siblings, pending owner
decisions and unfinished blocking handoffs in that run. Explicit manual pause
provenance participates in crew revision even when already automatically paused.
Retry plus resume plus continuation receipt commit together; replay
cannot create another attempt. A manual pause (including a new explicit pause
while already auto-paused), cancel or unknown launch vetoes automatic continuation.
An already executing run needs no resume. Current attempt is mandatory on later
outcome/review for handoff-retried tasks, preventing late old results.

FR10. Generic retry, coordinator recovery and planner amendments cannot bypass
an active handoff verification gate. An explicit originating-operator escalation
or cancellation records why the handoff is no longer being pursued; it leaves
the consumer parked and performs no retry/resume. Escalated retains its gate
and needs_owner duty. Explicit cancelled abandons this handoff gate; ordinary
operator retry authority and every remaining guard then apply separately.
Escalation/cancellation require origin/version authority but can clear
stale/cancelled source context without a still-current SHIP, avoiding an
unclearable link. Active gate stages are open/published/verified/escalated.
Continued and cancelled are final. The originating operator may explicitly move
escalated → cancelled with current version, reason and evidence, without retry
or resume. All linked-duty dispositions remain vetoed until continued/cancelled.
After cancellation the owner may start a new fully validated link or use the
separate ordinary operator recovery; no handoff is silently revived. Original owner
decisions and repository governance remain effective. A genuine new permission
or behavior decision is escalated; an already authorized technical publication
is performed by the sole Git owner without waiting for the user to ask again.

FR11. All operations share HTTP/MCP service implementations and typed errors.
Authorization precedes replay; exact committed envelopes replay before stale
version checks, changed payload/key reuse and fresh stale requests conflict.
Proofs are excluded from persisted payload/dedupe identity so an authorized retry
can use fresh proof. Rollback creates no records/messages/task/revision/wake
changes. Notifications cannot turn committed writes into reported rollback.

## Release boundary

No live Git, crews, installed/shared code, settings, SQLite, provider or GitHub
mutations. No automatic merge/rebase/cherry-pick/copy or source deletion. Private
actual Git fixtures prove the operator handoff workflow, not a live host fence.
Real BB origin delivery/permissions/lifecycle, constitutional real-agent
send/receive/ack, provisioning/backup and deployment/adoption stay OPEN.
