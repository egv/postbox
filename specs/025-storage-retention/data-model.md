# Generated storage data model

Registry v1: revision, ownerNonce, rootIdentity (path/dev/ino/uid), hostId,
pools[], leases[], pins[], replay records. Bounded JSON document in a new isolated
Store table, detached in both directions; CAS is inside a synchronous transaction.

Pool: id, tenantId, hostId, workspace (canonical path/dev/ino), kind,
relativeName, ownerNonce, state ALLOCATING/READY/ACCOUNTABLE, fs identity,
createdAt/lastUsedAt, no destructive lifecycle state. No deleting/deleted state is
implemented while the host fence is unsupported. Never reuse a foreign directory.

Lease: id, poolId, tenantId, runId, actorId, threadId if known,
createdAt, expiresAt, releasedAt|null, processProof=unverified.
Expiry is display/admission data only. Acquire replay after explicit release or
advertised expiry conflicts without exposing an unleased path; exact replay is
limited to an authorized unexpired unreleased lease. Root lock/CAS protects allocation metadata,
not native writer lifetime. A released lease is not a process-settled receipt.

Pin: id, poolId, tenantId, runId, actorId, reference, reason, createdAt.
Permanent deletion veto/audit; no TTL/unpin. It does not make mutable cache data
immutable. Sources/evidence/handoff outputs belong in protected storage outside pools.

Replay: tenant/actor/key + exact operation/payload, saved response. Same key changed
payload conflicts. Authority is checked before replay. An INITIAL CAS failure has no filesystem or
metadata writes. A FINAL CAS failure may follow durable intent/mkdir; retain both,
return no path/lease, and recover only the matching intent after fresh rechecks.
ALLOCATING ownership intent is durable before FS work. Crash recovery requires
matching nonce/identity and fresh run/member/environment/host proof. No history garbage collection is added.

Inventory: registryRevision, host capability, defaults, scanStart/scanEnd, complete/partial/unknown
logicalBytes/fileCount, availableBytes measurement and timing, age/retainUntil,
blockers. Never label logical bytes or thread archive counts physical freed bytes.

Only go-build-cache is supported; arbitrary scratch/build-output sharing is refused.
Workspace is actual environment ID/host/canonical path/dev/ino, not original run
repoPath. Completeness is an interval observation; budgets are soft admission checks
and concurrent unfenced filesystem writes can exceed them.

Acquisition requests persist runId/memberId/threadId provenance. Reconciliation
marks eligible pending requests ABANDONED with operator/time audit; complete and
abandoned records remain durable. ACCOUNTABLE is a registered ownership reservation,
not permanent absence or settled producers. Every budget/inventory re-inspects it;
matching late content is measured, proven absence is zero for that observation
only, and unknown/partial/foreign content blocks admission. Reconciliation preserves
all pools, nonces, use leases, pins, files and source/history; new use requires a
new key plus fresh authority, workspace, ownership and budget checks. See the
independently accepted corrections-design.md for pre-mkdir and late-helper protocol.
