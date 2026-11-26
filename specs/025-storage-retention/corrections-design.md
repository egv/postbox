# 025 implementation-review corrections

Frozen 7c518e5 remains NEEDS_WORK. No deletion, host-fence bypass, SDK core change
or real-host action is introduced. These four corrections require new causal tests
and independent acceptance before implementation, then new exact-revision review.

## Final replay lease check

In replay's final synchronous transaction, after fresh member/run and registry CAS,
reload the actual saved lease and recheck actor/member/thread/pool ownership,
unreleased status, valid advertised expiry and current clock. Return no path and
CONFLICT if it expired during any await. Expiry remains informational for producer
settlement and never releases the old lease. Both stores advance FakeClock while
an owned-FS proof is pending; assert no path/lease/registry writes.

## Measure recovered allocations before admission

Add a fixed read-only helper `inspect` operation: verify existing root/pool nonce,
identity, UID, protected ancestors and mounts, return proof; never mkdir/lock/write.
An allocating pool with a durable matching intent can be re-inspected/ensured by
its still-authorized original owner, but it is NOT counted as zero for final
admission. After ownership proof, construct a transient accounting view including
that pool under its observed identity and root proof, measure it with all other
ready tenant pools and enforce completeness + per-pool/tenant budgets. No state is
promoted until the final transaction. Re-prove root/pool after external observations
and before final CAS. Oversized, unreadable, linked/unsafe or unknown contents keep
the allocation intent and files retained and return no lease/path. Both-store tests
put sparse over-budget content and an unsafe entry into a post-mkdir/final-CAS-lost
intent, then retry; neither bypasses admission. Accounting is still observational.

## Explicit protected directory inventory

Storage root and every protected root must be disjoint in BOTH directions (equal,
ancestor, descendant all rejected). Resolve actual existing ancestors so symlink
aliases do not bypass the policy. Root aliases themselves still refuse. Resolve
relative database paths against the process cwd, and protect BOTH their declared
parent and the actual resolved database target's parent (SQLite/WAL/SHM and related
data), not just an absolute filename.

Always protect the conventional BB data root under the user's home, a nonempty
BB_DATA_DIR if present, and the database directories. Additionally require a
trusted host inventory callback for configured filesystem operations:
`resolveHost(): Promise<{hostId:string, protectedRoots:readonly string[]}>`.
The actual native adapter reads public SDK system.config().primaryHostId AND
.dataDir; these are present in SDK0.6.132 declarations. Missing/mismatched host or
missing/invalid directory inventory fails closed before intent/FS writes. The
entire actual BB dataDir protects plugin KV/secrets, Postbox/organizer state,
thread storage, catalogs/settings and other BB-owned data. The plugin storage
location may be added as an independent protected root. Constructor-provided roots
can only ADD protection; no caller/API flag can remove the defaults. The resolver
is a snapshot, not a lock or cleanup authority.

Member workspace resolution revalidates host/protected inventory before and after
FS awaits. Inventory/preview obtains the same trusted inventory before any scan;
unknown inventory yields unmeasured/blocked results without scanning data. Pass the
protected-root inventory to helper ensure/inspect/scan as defense in depth, with
canonical overlap checks before creation and after lock/observation. No source or
protected data-root traversal is performed for accounting. Tests configure private
BB data directories and separate private database directories (pools are siblings,
never beneath the database directory), plus relative-DB/nested-root/parent-root/
symlink-alias cases. Fixtures are adjusted to comply rather than weakening policy.

## Non-destructive abandoned-intent reconciliation

Add operator-only HTTP POST /v1/storage/reconcile and matching MCP/native RPC with
strict {poolId,key,expectedRevision}. It resolves only an ALLOCATING pool with
recorded acquisition provenance (runId/memberId/threadId stored with the original
pending request). Every pending owner of that pool must have a known terminal run
(done/stopped/failed) OR a dead/finished member. Unknown/missing provenance, a paused
live owner, or any still-live owner refuses. No process death/descriptor settlement
is inferred; this is ownership/accounting metadata only, not a use-lease release.

Under the initial revision, check operator authority and exact replay. Read-only
inspect matching nonce/proof and scan complete known content using a transient
proven identity (over-budget content can be retained/accounted, not admitted).
In the final transaction, recheck revision, operator, provenance and owner states;
if an owner reactivates or state changes, refuse without metadata writes. On
success save root/pool identity, mark ownership READY (not idle/deletion-safe),
mark the old pending acquisition requests ABANDONED with reconciler audit identity
and preserve their payloads/history, and record the new reconciliation request and
result. ABANDONED old acquire keys always conflict and never mint a lease; a valid
new acquisition uses a new key and normal fresh workspace/budget checks. No path
is returned by reconcile, no files are edited/deleted/adopted, and artifact pins
and use leases remain unchanged. Exact reconciliation replay after authority is
idempotent before fresh stale rejection; changed payload/key conflicts.

This frees pending metadata reservations and makes known owned content count in
future budgets, so a distinct later live run can allocate without resurrecting the
stopped run/dead member. Unknown/unsafe or incomplete physical content remains
retained and visibly blocks admission until a separately supported resolution;
no forced adoption or deletion is added. Capacity accounting reserves a release
slot for each active lease and prospective pending acquisition and one request
slot for reconciliation; bounds reject growth without stranding existing releases.

Causal regressions: stopped original owner remains permanently stopped/dead; an
operator reconciles its valid directory, a distinct live run allocates; old key
cannot replay; unknown/unsafe pool and live/reactivated owner refuse; two-instance
CAS/replay/authority tests preserve all files/history. Both stores and actual
packaged helper/native/HTTP/MCP seams are required. All full gates rerun sequentially,
PR9/shared/installed inputs re-audited; real cleanup/broker/agent/adoption remain open.

## Proven absence and late owned helper creation

Reconciliation covers a durable pending intent whose helper never reached mkdir,
not just an existing marked directory. Extend inspect with a precise union:
PRESENT (matching existing root/pool proof), ABSENT_ROOT or ABSENT_POOL (anchored
no-follow parent exists, exact leaf is ENOENT, protected/mount/UID proof valid),
and UNKNOWN (partial root/pool without valid proof, foreign/special/link/permission
or ancestor ambiguity). A missing ancestor is UNKNOWN. If a previously committed
root/pool identity disappeared, do not clear/replace that identity as a new absent
allocation. No mkdir, marker creation, adoption or removal occurs in inspect.

For an original ALLOCATING intent with no committed pool identity, proven absence
can be reconciled without assuming its helper exited. Preserve the pool ID, name,
root/pool nonces, provenance and a durable ACCOUNTABLE pool/tombstone state; mark
the old pending keys ABANDONED with audit. Keep the global root nonce and any known
root identity. Never drop the row/name or invent a zero-size permanent snapshot.
The state means known ownership reservation, not nonexistent forever or settled.
A late earlier helper can only create that still-registered name/nonce; it cannot
complete the old lease because fresh authority/state/CAS and ABANDONED checks deny
it. Its late directory is therefore tracked, not orphaned/adopted.

Every later budget/inventory observation re-inspects ACCOUNTABLE records. At an
observed safe absence, report logical zero for that interval only. At matching
late creation, obtain proof and include actual complete scan bytes in totals.
Partial/foreign/unprovable state becomes incomplete/unknown and blocks new
admission, preserving everything. Never use a saved absence result as a future
budget exemption. Concurrent growth/late creation remains part of the documented
soft observational budget, not a hard quota. Bound inspections by the existing
64 pools and per-helper limits; no unsafe generic scan of unknown directories.

An authorized NEW acquisition of the same actual workspace/kind may use the
retained nonce reservation with a new request key, perform ensure/inspect plus
fresh full accounting and final authority/CAS checks, then issue a NEW lease.
Old keys cannot reactivate. Unknown/unsafe objects are never adopted. Distinct
later live work can allocate while the safely observed absent/accounted reservation
remains tracked; no direct resurrection of stopped run/dead member is required.
Reconciliation can also abandon eligible pending acquisitions on an already READY
pool (preserve ready proof/data); only pending owner states are considered, not
completed leases. Recheck all targeted provenance/owner states in final transaction
and refuse live/reactivated/unknown pending owners or revision races. Preserve every
use/artifact lease and accepted reference, and never infer process settlement.

Tests: intent committed then helper failure before root mkdir; existing valid root
then failure before pool mkdir; partial missing-marker object stays unknown;
owned delayed helper is paused before mkdir, original owner becomes terminal,
operator records safe absence, later distinct live work allocates, earlier helper
then creates its STILL-REGISTERED pool but cannot return a lease; a subsequent
measurement includes late content (or refuses unsafe content). Both stores retain
files/history and original owner terminal/dead throughout. No deletion is added.
