# Implementation Plan: Owned generated storage

**Branch**: `feat/025-storage-retention` | **Date**: 2026-11-12 | **Spec**: [spec.md](spec.md)

## Summary

Build an independently useful allocation/reuse, durable leases, accounting and
read-only retention feature on frozen PR9. The current host has no enforced
command-broker/child-settlement/native-dispatch fence, so both manual and automatic
hard deletion are UNSUPPORTED. Do not implement a fake production capability or
claim synthetic deletion fulfills real Go autocleanup. The helper creates and
reads only explicit allocations; no recursive removal primitive is shipped.

## Technical Context

TypeScript/Node24, existing Fastify/TypeBox/MCP and Memory/SQLite. A fixed packaged
Python3 helper provides component-by-component dirfd/O_NOFOLLOW creation and
bounded read-only accounting; no shell/user program, no arbitrary process
inspection, no new dependencies/install. It is embedded as a fixed source string
in the engine bundle. Unsupported helper/platform/root observations fail closed.
Only server-local configured root+host operate; disabled config creates nothing.
Private clone/dependencies/output: `/private/tmp/postbox-storage-025`, based on
PR9 176c440706f7addf56ac006cb841b4364c1b01cc; PR base is the unchanged PR9 branch.

## Constitution Check

Contract-first spec/data-model/contracts precede tests/code and independent design
acceptance is required. TDD uses actual disposable filesystems plus both stores,
transport and public SDK packaged harness. P1 allocation/accounting is a shippable
MVP independent of P2 policy/unsupported-cleanup reporting. No constitution edit.
The owner forbids real acceptance agents/provider calls; the Principle IV live
MCP send/receive/ack gate is explicitly deferred, not passed. Only authorized
existing OpenAI development/review threads are used. This is offline reviewable
scope, not release/adoption completion.

## Project Structure

- `src/storage/types.ts`, `filesystem.ts` and fixed helper source: ownership and
  bounded filesystem API, no remove/quarantine operation.
- `src/services/generated-storage.ts`: admission, registry/leases/pins/preview.
- `src/store/{store,memory}.ts`, `src/store/sqlite/{schema,sqlite-store}.ts`:
  additive isolated registry persistence with transactional revision CAS.
- `src/contracts/storage.ts`, `src/http/routes/storage.ts`,
  `src/mcp/tools/storage.ts`: same authority/strict contract.
- `src/config/config.ts`, `src/services/container.ts`, `src/http/app.ts`,
  `src/mcp/server.ts`: bounded optional wiring, separate from message retention.
- `bb-plugin-postbox/storage-rpc.ts`, `crew-tools.ts`, `server.ts`: native union
  and local member tools; no frontend/sidebar change required for this slice.
- `tests/{contract,integration}/storage*.test.ts`,
  `bb-plugin-postbox/tests/packaged-storage.mts`: actual private filesystem and
  SDK bundle evidence, zero real providers/live DBs.

## Allocation and filesystem boundary

Root+host are explicit startup configuration (`POSTBOX_STORAGE_ROOT`,
`POSTBOX_STORAGE_HOST_ID`), both absent by default. Root must be normalized absolute
and disjoint from workspace/repository and protected Postbox data paths; it must be a
NEW empty root or have the exact registry ownership marker, never an existing
arbitrary folder. The configured parent must already exist. Traverse ancestors
with directory descriptors and NOFOLLOW; reject symlinks, NUL, traversal, root
replacement, wrong UID/unsafe permissions and device changes. Do not infer trust
from `/tmp`, README contents or an extension. Fixtures use canonical /private/tmp.

Only go-build-cache is supported; scratch/build-output return INVALID_BODY before
any allocation. Sharing arbitrary output/scratch directories would overwrite work;
per-task cache namespaces would restore the original cache explosion.

Pool IDs are opaque hashes of server-resolved tenant/host/workspace/kind, not
caller paths. Workspace identity comes from a trusted member bbThreadId → actual environment
path/host resolver bound to the local host (public SDK in embedded mode). Operator
requests must name a live same-run member; members cannot select another member.
No resolver or incomplete/mismatched host/environment fails closed, including
standalone external engines without an adapter. Never substitute the original
CrewRun.repoPath under worktree isolation. Actual environment ID/path/host and
workspace realpath/dev/ino are pinned and re-resolved before final commit. Two
members in the same actual workspace reuse one pool; two worktree environments
from one run get separate pools. Root and workspace must be disjoint: neither
may equal or be an ancestor of the other; sharing common ancestors is allowed. A durable
ALLOCATING intent and random owner nonce precede mkdir. Fixed helper under an
exclusive root flock creates only the exact validated pool component and proof
marker with exclusive create; idempotent recovery reads matching owner proof.
Mismatch, partial creation or foreign entry is retained/reported, not removed.
No command, target path, arbitrary environment or cleanup program is accepted.
The Go path is returned with GOCACHE guidance, but writer enforcement is explicitly
unverified; callers may reuse it without making it deletion-safe.

Read-only scanning opens anchors/children without following links, bounds entries,
depth/time/stdout, rejects unexpected objects/links/mount/device changes, and
reports unknown/partial safely. Identity/hash checks are evidence, not a writer
fence. Scans do not chmod or create root/lock/markers. A symlink/hardlink/unknown
mount yields blocked measurement, not deletion. Byte totals count logical sizes;
free/available statvfs is separate and no reclaimed-byte field is invented.

## Registry and service boundary

A new `generated_storage_registry` table holds one versioned JSON document with a
revision, outside all allocations; Store getter/CAS returns detached snapshots.
Memory participates in existing complete rollback and SQLite uses the same
synchronous transaction. No changes to task/run/review/attempt/reservation data.
Pool key unique in the registry; all FS awaits occur outside transactions.
Service serializes operations per instance and CAS handles multiple instances.
Two-phase allocate intent is durable; a competing lease/allocation sees an
in-progress intent and returns/retries a conflict; retry of the same key/payload
replays without a second lease or directory. Partial failure is visible, never
silently adopted. Root identity is persisted at first allocation and revalidated.

Acquisition requires same-tenant run, operator (explicit memberId) or live same-run
crew member (its own memberId only); the
run must be planning/executing/reviewing. Reject parked/terminal/missing states,
foreign hosts/workspaces, stale registry revision and incomplete key/revision
pairs before side effects. Caller cannot choose task-based pool keys. Broker
process identity is UNKNOWN, not a caller-supplied verified PID. Release requires
lease owner or operator, keeps history, updates last use, does not assert process
settlement. Artifact pin records reference/reason permanently; no unpin API. Pins cannot make
mutable cache contents immutable; accepted output/evidence must be outside the pool.
Expected revision + request key provide exact replay before fresh stale rejection,
after authority. Acquisition replay also rechecks live authority/environment and
that the saved lease is unreleased and not past its advertised expiresAt. If
released/expired, conflict without returning the saved path or minting a lease;
request a fresh key. Expiry is still only informational: the old lease remains
unreleased until an explicit release and never authorizes deletion.

Budget uses complete recent traversal observations only; incomplete
inventory refuses new admission. Record scan start/end; complete does not mean an
atomic point-in-time snapshot. Detected replacement/growth/read errors make it
incomplete. Concurrent unfenced writers can exceed the 8/32GiB soft admission
budgets before/after admission. Before reserving intent, recheck the registry
revision against the freshly measured inventory; a revision race forces a fresh
measurement, not reuse of stale totals. Metadata/lease limits refuse growth rather than
prune accepted audit/history. Pool directory count is bounded at 64/tenant; leases/replays/pins are bounded at
4096 entries each and capacity exhaustion refuses growth, not history pruning.

Two-phase acquisition: initial CAS/authority/measurement validation precedes any
filesystem write and durably reserves ALLOCATING intent plus owner nonce and exact
request. Helper creation/validation occurs outside transactions. Re-resolve actual
thread/environment/workspace and root proof afterward, then in the final atomic
CAS validate fresh run/member/host/workspace identity, intent ownership and registry
revision before creating a lease or returning a path. Run stop/member death or
CAS loss returns conflict/forbidden with no path exposure; already-created directory
and ownership intent remain retained. There is no claim that a final CAS failure
undoes earlier durable intent/FS writes. Same-key pending retry may recover only
the exact matching owned intent/proof, remeasure and redo all current checks.
Unknown/partial/mismatched entries are retained, never removed or silently adopted.
A second instance must re-read/re-measure/revalidate instead of overwriting a newer
registry. An expired/released final result cannot be resurrected by replay.

Preview reads current registry, all associated run/task/member/held-reservation
states and bounded accounting. It reports active/claimed/leased/pinned/unknown,
retention age, budget, and always the unsupported host-fence capability. Manual
cleanup re-runs preview and returns `deleted:0`, `reclaimedBytes:null`,
`capability:unsupported_host_fence`; it never mutates registry or filesystem.
There is no dangerous automatic scheduler; status states automatic hard deletion
unavailable. Retention evaluation is available through supported preview methods.

## Validation

Baseline pinned PR9; design accepted before new production tests/code. Causal
HTTP/MCP RED before routes; filesystem RED on absent ownership/scanning guards,
then GREEN with actual temp roots/dirty git/source/evidence fixtures. Both stores
exercise CAS, replay/authority, registry rollback, leases, pins, restart and crash
intent recovery. Assert hashes and task/review/attempt/SHIP/reservation history.
All traversal/alias/link/mount/unknown and reactivation tests must preserve data.
Unsupported real mounts/platform proofs are reported as unsupported, not skipped
passes. The private process reproducer owns its children/files and shows the
missing fence; it performs no arbitrary host process inspection or reclamation.
Sequential full tests/lint/root+plugin types/engine+plugin builds, actual packaged
SDK harness. Freeze exact commit/tree/artifacts, independent OpenAI final review,
separate draft PR and scope/blocker manifest. No merge or runtime action.

## Complexity Tracking

| Deviation | Why necessary | Rejected alternative |
| --- | --- | --- |
| Principle IV real-agent round-trip deferred | Owner explicitly prohibits real acceptance agents/provider calls | Fake fixtures cannot be relabelled real acceptance |
| Destructive part remains capability-blocked | Current SDK cannot enforce native writer/child settlement or atomic exclusion | Idle/lsof/TTL/setting/advisory hook cannot safely substitute |
| Fixed Python3 helper | Node path checks followed by recursive operations do not provide anchored NOFOLLOW creation/scans | No new native addon, Python install or generic rm fallback |

Read-only clarification independently accepted by @thread:thr_pg6t7fgbu6: scans
issue no explicit registry/lease/permission/content/user-controlled timestamp
writes. Ordinary kernel/filesystem access times may change due to reading owned
registered directories/proofs; no universal no-atime guarantee is claimed. A
single private Darwin observation does not establish behavior on every mount.
Source/evidence roots are not scanned. This does not grant cleanup authority.
