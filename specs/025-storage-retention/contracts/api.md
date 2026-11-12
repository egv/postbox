# Additive v1 storage contracts

HTTP prefix `/v1/storage`; MCP names `postbox_storage_<operation>` delegate to
exactly the same service methods. Native operator RPCs retain error.status.
Strict JSON schemas reject unknown fields, empty/overlong IDs and unbounded input.
No caller supplies a filesystem path for registration or cleanup.

- GET `/status`: acting actor; capability/defaults/configured state, no FS creation.
- POST `/acquire`: {runId,memberId?,kind,key,expectedRevision}; kind go-build-cache only.
  Scratch/build-output are unsupported and reject. Same-run member (self only) or
  operator (explicit memberId); live nonterminal run, trusted actual member
  environment/host/workspace resolver,
  configured host. Original run.repoPath is never a fallback. Returns {pool,lease,registryRevision,environment?}; Go environment
  is {GOCACHE:path}. Does not claim enforced use or deletion safety.
- POST `/release`: {leaseId,key,expectedRevision}; lease actor or operator;
  returns detached released lease/revision, repeated exact envelope replays.
- POST `/pin`: {poolId,runId,reference,reason,key,expectedRevision}; run access,
  owner/operator; permanent retain pin. A pin is a veto, not arbitrary adoption.
- GET `/inventory`: acting actor; tenant-scoped bounded registered pool accounting.
- POST `/preview`: {} only; operator; read-only policy and accounting, no markers,
  locks, write transactions, timestamps or tombstones. Always reports unsupported
  native/writer fence even if age/lease predicates otherwise look eligible.
- POST `/cleanup`: {} only; operator; fresh same evaluation with deleted=0,
  reclaimedBytes=null, capability=unsupported_host_fence. No apply/force/unsafe flag.

Status/list/read schema may use explicit structured results; handler errors retain
existing INVALID_BODY400/FORBIDDEN403/NOT_FOUND404/CONFLICT409/INTERNAL500. Disabled
or unsupported allocation is a bounded CONFLICT with actionable reason, never
an automatic fallback to an arbitrary path. List does not leak another tenant's
paths/lease/pin data. Operator = actor that is not a crew member, following PR9.

Native member acquisition/release/pin uses calling thread -> member identity and
PR9 shared-bearer fail-closed guard; no caller actor override. Operator preview,
cleanup/inventory/status use configured credential authority (not necessarily
operator). No install/reload/settings/sidebar change is performed by these APIs.

Acquisition exact replay is authorized only while its saved lease is unreleased,
unexpired and its member/run/actual workspace remains valid. Released/expired or
no-longer-authorized replay conflicts/refuses without a path or new lease. Expiry
does not release the old lease or prove death. Initial CAS rejects before writes;
final CAS failure retains earlier ownership intent/files and exposes no unleased
path. Same-key pending retry recovers only matching proof after fresh measurements
and authority/environment checks. Inventory completeness is an observation interval,
not a hard filesystem quota; revision changes require remeasurement.

Read-only clarification independently accepted by @thread:thr_pg6t7fgbu6: scans
issue no explicit registry/lease/permission/content/user-controlled timestamp
writes. Ordinary kernel/filesystem access times may change due to reading owned
registered directories/proofs; no universal no-atime guarantee is claimed. A
single private Darwin observation does not establish behavior on every mount.
Source/evidence roots are not scanned. This does not grant cleanup authority.
