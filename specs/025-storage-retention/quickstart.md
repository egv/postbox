# Offline acceptance walkthrough

Only private temporary roots and synthetic runs/providers/databases are used.
Configure startup root+host and trusted actual-member environment resolver on the isolated harness; acquire a go-build-cache pool
for a fake live run twice with distinct keys and observe path reuse. Explicitly
set GOCACHE only in a future authorized producer integration; this feature does
not change existing processes, Go settings or caches. Release leases and record
an artifact pin; observe size/age/budget and permanent retention blockers. Preview
and manual cleanup preserve every byte and report unsupported_host_fence. No
automatic hard deletion is advertised. No source/worktree/history removal occurs.

Run full sequential gates, actual built SDK fake-host smoke and exact-revision
independent review. Runtime/adoption, real broker implementation/acceptance and
any real-host cleanup require separate authorization. PR9 stays frozen/unmerged.

Go-only scope: scratch/build-output pooling is refused. A pin does not make mutable
cache bytes immutable; preserve accepted outputs outside the pool. Tests include
two actual worktrees from one run, stale/renamed/foreign environments, release→old
acquire replay, post-mkdir stop/death/CAS loss and concurrent changing scans.
