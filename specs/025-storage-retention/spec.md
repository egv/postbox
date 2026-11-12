# Feature Specification: Owned generated storage and retention

**Feature Branch**: `feat/025-storage-retention`
**Created**: 2026-11-12
**Status**: Independently accepted for offline implementation; real cleanup unsupported
**Input**: Owner storage request through @thread:thr_gk5jxuu28b; subsequent scope clarification requires useful allocation/reuse/accounting now and an honest host-broker capability gap rather than synthetic-only Go autocleanup.

## User Scenarios & Testing

### User Story 1 — Stop multiplying private build caches (Priority: P1)

An agent obtains one explicitly owned reusable cache per workspace and kind, and
records each use separately. An operator can inspect ownership, logical size,
age, budgets and retention status without touching source or evidence.

**Why this priority**: A shared pool prevents new per-task/review cache directories
without requiring deletion authority. It is an independently useful MVP.

**Independent Test**: Two tasks/review attempts in one workspace obtain the same
pool and distinct leases; another workspace/tenant gets a different pool. Real
temporary files demonstrate accounting, persistence/restart, idempotency and
unchanged source/evidence sentinels.

**Acceptance Scenarios**:
1. Given an explicitly configured local allocation root, when members acquire
   the same workspace/kind repeatedly, then one pool is reused and each use is leased.
2. Given an existing user cache or any unknown path, acquisition never adopts it.
3. Given incomplete measurements or an exceeded admission budget, new allocation
   is refused; active or protected data is never removed to satisfy the budget.
4. Given no trustworthy local host/root configuration, status explains disabled
   operation and allocation refuses without creating directories.

### User Story 2 — Explain retention and refuse unsafe deletion (Priority: P2)

An operator requests dry-run or manual cleanup and sees exactly what is owned,
what policy would retain, and why actual reclamation is unsupported on the current
host. No thread archival, run/history deletion or source changes occur.

**Independent Test**: Preview and manual cleanup of eligible-age terminal fixtures
leave every filesystem entry and task/review/attempt unchanged. A private child
process reproducer shows why parent exit plus idle/open-file snapshots do not
fence a later detached writer. Results identify the missing broker contract.

**Acceptance Scenarios**:
1. Given leased, pinned, active, queued, background, terminal, unknown or foreign
   state, preview retains the resource with a bounded reason.
2. Given released leases and terminal work older than retention, current-host
   manual and automatic deletion still refuse `UNSUPPORTED_HOST_FENCE`; TTL,
   terminal status and empty open-file observations cannot grant deletion authority.
3. Given accepted artifacts, their explicit durable retention leases never expire.
4. Given interruption or repeat requests, metadata is idempotent and no duplicate
   pools or claims of reclaimed disk appear.

Scratch/build-output sharing is excluded: unlike Go caches, arbitrary writable
outputs are not concurrency safe. No per-use cache directories are introduced.
Accepted artifacts must be stored outside mutable cache pools; permanent pins
are retention vetoes/audit, not immutability or producer fencing.

### Edge Cases

Traversal, aliases, ancestor/entry symlinks, hardlinks, special files, nested
mounts, permission/read failures, wrong host/tenant, unknown ownership, root
replacement, concurrent allocation/lease acquisition, changing run revision,
crash during directory creation, expiry with a live or unknown producer,
missing workspace, oversized scans, sparse/APFS/shared blocks, and stale previews.

## Requirements

### Functional Requirements

- **FR-001** Only new service-allocated pools under a separately configured root
  are owned. No legacy directory adoption or path supplied by a cleanup caller.
- **FR-002** Pool identity uses tenant + trusted actual member environment/host + canonical workspace identity +
  supported kind (`go-build-cache`); scratch/build-output are explicitly unsupported
  until safe producer isolation exists. Task/member/review/attempt
  do not multiply directories. Go itself keys compatible cache contents.
- **FR-003** Operator acquisition selects an explicit live run member; a trusted
  host-local thread → environment resolver supplies its actual workspace and host,
  never CrewRun.repoPath as a worktree stand-in. Missing/foreign/stale resolution
  refuses. Final lease commit revalidates run/member/environment/root identity
  after filesystem awaits. Every acquisition creates an actor/run lease before returning the
  path. Release is explicit; expiry is informational and never proof of death.
  Native/process identity and writer exclusion remain UNVERIFIED on this host.
- **FR-004** Initial CAS, persistent intent, root/pool ownership proof and final per-registry revision
  prevent silent adoption, duplicate pools and stale updates across restart.
- **FR-005** Preserve sources, dirty/unmerged work, git metadata, lockfiles,
  databases/WAL, credentials, reports, traces, screenshots, causal evidence,
  task/review/attempt/SHIP records and accepted handoffs. No deletion code is
  authorized in the supported slice. Artifact retention pins are durable.
- **FR-006** Read-only accounting scans registered roots only, with bounded work,
  and reports complete/partial/unknown measurements, logical bytes and age.
  Filesystem available bytes are separate observations, never inferred from
  logical totals or thread archival. APFS/shared-block logical sums are not physical savings.
- **FR-007** Budgets are admission controls, not filesystem quotas. Exceeding a
  budget refuses new leases/allocation without deleting or killing active work.
- **FR-008** Dry-run changes no filesystem or registry data. Manual cleanup uses
  the same policy and revalidation, but reports unsupported host fencing without
  performing deletion, quarantine, chmod, unpin or archive. Automatic hard deletion
  is unavailable, not secretly enabled through a setting or test-only capability.
- **FR-009** Pin the minimal enforced host-local command-broker contract: acquire
  a durable resource fence BEFORE path exposure/injection; track all child and
  detached writer/descriptor lifetimes; settle them before releasing; serialize
  every writer admission and reactivation against cleanup; host/mount/path proof.
  Current SDK announcements/dispatch hooks/snapshots do not provide that contract.
- **FR-010** HTTP, MCP and supported native operator/member adapters share strict
  schemas, caller/tenant authority and stable errors; shared bearer member tools
  keep PR9's fail-closed boundary. Operations and results are bounded.

### Key Entities

- Pool: durable ownership, local host, canonical workspace, fixed kind, generation,
  allocated directory identity, creation/last-use time and accounting status.
- Use lease: actor/run ownership and request identity, acquisition/release/expiry;
  expiry never authorizes destructive action.
- Artifact pin: permanent retention reference/reason with actor/run audit identity.
- Inventory/preview: measured bytes, age, policy, budget status and explicit blockers.
- Host capability gap: required enforcement contract and a reproducible failure
  of snapshot/advisory substitutes; no synthetic result attests to a live host.

## Success Criteria

### Measurable Outcomes

- **SC-001** Repeated task/review uses create one pool per workspace and kind, with
  zero mutations to adjacent source/evidence fixtures.
- **SC-002** Every supported inventory/preview identifies logical measurement
  completeness and keeps physical free-space observations separate.
- **SC-003** Every uncertain ownership/activity/fencing case preserves all data
  and returns a reason; no cleanup response reports invented reclaimed bytes.
- **SC-004** All applicable tests and independent exact-revision review pass;
  PR9 and installed/shared artifacts remain unchanged.

## Assumptions

Defaults: 24h idle retention for Go; scratch/build-output remain unsupported. 8GiB per pool and
32GiB per tenant admission budgets; 64 pools, 100000 scan entries and 5s helper
budget per request. Retention is advisory while host fencing is unsupported.
The feature is host-local and requires explicit root + host configuration at a
later adoption boundary; it never assumes a remote pathname is local authority.
No owner behavior choice remains. Real Go-cache autocleanup is capability-blocked,
not part of a synthetic completion claim.

Accounting completeness means a bounded error-free traversal observed over a
recorded interval, not an atomic current snapshot. Detected changes produce
incomplete/unknown results. Concurrent writers may exceed budgets during or after
admission; registry CAS does not version file bytes. Released/expired acquire
replay returns a non-reactivating conflict requiring a new key; expiry never
releases the old lease or proves producer settlement.

Read-only clarification independently accepted by @thread:thr_pg6t7fgbu6: scans
issue no explicit registry/lease/permission/content/user-controlled timestamp
writes. Ordinary kernel/filesystem access times may change due to reading owned
registered directories/proofs; no universal no-atime guarantee is claimed. A
single private Darwin observation does not establish behavior on every mount.
Source/evidence roots are not scanned. This does not grant cleanup authority.
