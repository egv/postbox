# Required host-local generated-storage broker contract (NOT AVAILABLE)

Before a cache path is returned/injected into a command, a trusted host-local
broker must acquire a durable allocation generation fence. It must own every actual
producer launch and serialize new writer/reader admission, native reactivation and
cleanup. Native dispatch hooks/announcements are not this contract.

Required receipt: stable host+boot identity; allocation ID/generation and root/
mount/inode proof; server-issued operation identity; actual child start identity;
enforced descendant/detached-process membership; any inherited or transferred
file/directory descriptors; termination/settlement of all writers and readers;
artifact publication leases and accepted references transferred to protected
storage before release. PID, process-group leader exit or TTL cannot stand alone.
Do not kill unrelated user processes to fabricate settlement.

A cleanup reservation must atomically close admissions for that generation,
revalidate all authority under the same fence, prevent every new use until final
commit/recovery and remain closed across broker/engine crashes. Filesystem deletion
must separately prove NOFOLLOW/no traversal/no mount or foreign inode/hardlink
crossing under enforced exclusive namespace ownership, with durable quarantine/
interruption recovery. On ambiguity, retain and report unsupported.

Current host gap: public SDK0.6.132 provides no such enforced producer broker or
atomic native admission/descriptor-settlement primitive. An ordinary child wrapper
can exit while a detached child retains a cache fd and writes later; even an empty
open-file snapshot before a future open is not a fence. The private reproducible
fixture in tests demonstrates this gap without inspecting arbitrary host processes.
No synthetic receipt or config boolean is accepted by the real service as proof.

Until this contract is implemented and independently validated on a real host,
manual and automatic deletion of these filesystem pools remain unsupported. This
is a technical capability blocker; there is no owner preference to settle.
