# Offline implementation evidence and limits

Candidate base is frozen PR9 commit 176c440706f7addf56ac006cb841b4364c1b01cc.
Supported scope is new explicitly owned, host-local reusable Go cache pools,
durable ownership/use leases/permanent retention pins, bounded interval accounting,
soft admission budgets and read-only preview. Scratch/build-output and every
manual/automatic hard deletion remain unsupported. There is no removal helper,
force flag, fallback recursive delete, legacy-directory adoption or scheduler that
can turn observations into deletion authority. Existing tool invocations/settings
are unchanged; only clients explicitly using the returned GOCACHE opt into reuse.

## Design and governance

The first nine-document design received NEEDS_WORK. Corrected design received
independent SHIP from @thread:thr_pg6t7fgbu6, request SHA256
d3d0880ca5b19595d9788d690f0319c5c89b636d699ea06c5b8daea3982fddb4.
Exact accepted bytes and all nine hashes are retained under the private evidence
folder accepted-design/ and design-acceptance.json. The subsequent read-only
kernel-atime wording clarification separately received SHIP. No real agent gate,
core SDK implementation, installed host cleanup or adoption was accepted.
Existing OpenAI thread @thread:thr_q3hdccybmk implemented the four filesystem/
private host-gap files; the root owns registry/service/transports/integration.
The independent reviewer did not implement those changes. No new crew was started.

## Causal regressions

Initial HTTP/storage contracts failed with missing routes, and both-store CAS
contracts failed before registry methods existed. Actual private filesystem RED
then GREEN covers ownership/nonce/inode proof, exclusive allocation/reuse,
unknown/foreign roots, Git/worktree/thread-storage/.ssh protection, root traversal,
workspace aliases, symlinks/hardlinks/special files, bounded scans and observed
concurrent replacement/change. The helper's only actions are workspace, ensure
and scan; there is no removal action.

Additional real failures and fixes: changed member thread during an allocation,
root replacement after workspace observation, old acquire replay after environment
change, a foreign environment incorrectly accepted without server-primary-host
verification, and MemoryStore shared-buffer alias escape in the new registry.
Focused logs retain each causal RED and later GREEN. The prior PR9 shared-bearer
all-native-tool test now checks fourteen tools rather than eleven; all three new
storage member tools retain the same fail-closed identity boundary.

Both-store service tests preserve existing SHIP/task/review/attempt/activity and
reservation data, actual source/report fixtures, and exercise distinct worktrees,
same actual workspace under two environment records, released/expired replay,
authority and cross-actor refusal, run stop/member death/changed environment during
filesystem awaits, initial/final CAS races, retained ownership-intent recovery,
soft sparse-byte budget and incomplete scan refusal. Metadata admission reserves
slots for every current and pending lease release; a full metadata budget cannot
strand admitted leases. Committed SQLite ownership/lease/replay and prior SHIP
records also survive closing and reopening the database. A final-CAS failure can retain
an already-created owned directory/intent; no rollback or unleased path exposure
is falsely claimed. Pins are veto/audit, not immutable artifact storage.

## Packaging and host capability

The actual built dist/server.js and embedded Python source run under the public
SDK fake host with a disposable terminal-only SQLite fixture. Actual read-only
helper accounting, native typed403, unchanged source/cache content, zero native
metadata updates and zero SDK thread spawns are asserted. There is no live engine
or provider. Earlier frozen PR9 packaged server reproduced missing storageStatus
before the new bundle was tested. These are packaging/observation checks, not
proof of a real producer fence or real Go-cache autocleanup.

The private owned-child reproducer falsifies parent-exit/early-snapshot settlement:
a detached child can later write through a retained fd or a future open. It only
creates, signals/drains and removes its own disposable fixtures. No arbitrary host
process inspection occurs. The current public SDK does not enforce the command
broker contract pinned in host-capability.md. Production manual/automatic deletion
therefore always reports unsupported_host_fence, deleted zero and reclaimedBytes
null. A synthetic test cannot promote that capability.

Helper work/input/output and kill attempts are bounded. The adapter waits for its
owned child's close event before reporting completion; if the OS never settles
that child even after the bounded signal attempts, the operation remains pending
rather than pretending the writer stopped. This is an availability limitation,
not a wall-clock settlement guarantee. A helper allocation flock is not a native
writer fence.

## Measurement limits

Completeness means bounded traversal observed over recorded start/end times;
registry CAS does not version file bytes or impose a hard quota. Detected changes
or unsupported reads/mount proof produce incomplete/unknown measurements. The
actual Darwin/APFS temporary fixture and sparse-byte accounting were exercised;
no privileged nested mount was made, and Linux code was not run here. No general
mount or hostile same-UID exclusion proof is claimed.

Read-only operations issue no explicit contents/registry/lease/permission/user-
timestamp writes. Ordinary kernel access times may change. A single unchanged-
atime Darwin fixture is not a guarantee for other mounts. Logical cache sizes and
statvfs available bytes remain separate; no physical savings are inferred.

Supervisor's historical manual receipt reports 71 caches, logical702.799922943GiB
before and0.000541687GiB afterward, with available filesystem bytes increasing
226640203776 (~211.08GiB), and source/evidence hashes preserved. Those supplied
aggregates are context only; this feature did not repeat or generalize that cleanup.

## Final candidate gates

Exact source/artifact pins, actual test counts/commands/exits, protected-input audit,
independent final verdict and draft PR are recorded externally after source freeze
in the candidate manifest. Full applicable tests, lint/format, root/plugin types,
engine/plugin builds, original PR9 packaged harness and new packaged storage harness
must pass sequentially. Real broker/native/real-agent/backup/adoption/cleanup gates
remain separate. PR9, prepared snapshots, shared/installed files, active crews,
FleetOS source and live SQLite are not modified or opened by this work.

Validation accounting: the first broad run passed tests but stopped on an unused
import; the next encountered a five-second aggregate multi-helper fixture timeout
under excessive worker concurrency; the third passed 518 tests/types/builds and
stopped on two documentation EOF blank lines. Those diagnostic failures are
retained, not claimed as product RED. The final suite bounds workers at four and
gives the multi-helper contract case 15s; each real helper limit is unchanged.
