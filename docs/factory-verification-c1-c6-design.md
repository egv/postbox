# Factory Verification Jobs & Stage Recovery — Design (Epic C, C1–C6)

- **Status:** Attempt 2 revision addressing Review #1 P2 findings; §4.2 constrained refinements confirmed via supervisory guidance `01MACVS0EST50KDP9DNSTVXANE` (awaiting independent design review `SHIP`)
- **Base commit:** `c2e54b8563842281135b3fcb9819a58464e9ae04` (`feat/factory-verification-c1-c6`, merged #79)
- **Scope:** Generic stage-aware verification jobs and recovery (C1a, C1b, C2, C2a, C2b, C3, C4, C5, C6) in `egv/postbox`
- **Out of scope:** UI/Mission Control (D1–D2), legacy import (D3), rollout/rehearsal (D4–D5), `bb-plugin-postbox/`, #43/#70, Orobas, reference packs (P1–P4, G1–G7), A5 evidence-only fulfillment (remains disabled)
- **Guidance records:** Owner approval item `01MACK15PPQCJKJHK5448925AZ` / reply `01MACTX1KH7E30N4Q1HG481TYT` (§4.1); supervisory refinement confirmation item `01MACVP162FB71287HCZDFFC02` / reply `01MACVS0EST50KDP9DNSTVXANE` (§4.2)

---

## 1. End-to-End Trace on Actual Merged #79 Source

Every stage below is traced against the merged #79 code in `/home/egv/dev/postbox-factory-c1-c6`.

### 1.1 Admission & Policy Pinning

- `SharedService.admit` (`src/services/shared.ts:1847-2005`) reads issue labels and extracts text paths (`extractPathsFromText`), evaluates `planningCapabilities` via `evaluatePlacementCapabilities`, and derives an immutable `effectiveVerificationPolicy` via `deriveEffectiveVerificationPolicy(placementCfg, { issueLabels, paths: issuePaths })` (`src/domain/placement-rules.ts:937-968`).
- When opted in (`scope.verificationPolicy !== undefined || isVerificationPolicyOptedIn(placementCfg)`), `metadata.effectiveVerificationPolicy`, `metadata.requiredChecks`, and `metadata.qaChecks` (when `stageChecks.qa` is non-empty) are persisted on `SharedRunRecord` inside `metadata.coordination` (`src/services/shared.ts:1988-2005`).
- `metadata.qaStage` is set from `scope.qaStage` or defaulted to `'required'` when the issue carries the `postbox` label (`src/services/shared.ts:1979-1983`).
- `pinnedStageChecks` (`src/services/shared.ts:174-190`) unions `taskLabel.workChecks` / `taskLabel.reviewChecks` / `metadata.qaChecks` with `effectiveVerificationPolicy.stageChecks[stage]`.
- `deriveStageChecksWithActualPaths` (`src/services/shared.ts:129-146`) exists as a pure monotonic helper that unions `currentChecks` with `evaluateStageRequiredChecks`, but is not yet fed authoritative actual diffs in #79.
- `hasUnverifiablePathChecks` (`src/services/shared.ts:156-168`) and `stageVerificationGateBlocked` (`src/services/shared.ts:200-209`) fail closed whenever an opted-in stage has pinned checks or potentially matching path-based check rules.

### 1.2 Invitation Publishing & Discovery (`inbox`)

- `SharedService.publishInvitation` (`src/services/shared.ts:5181-5273`) publishes `planning_request`, `work_available`, `review_available`, or `qa_available` events into role mailboxes (`coordinatorActorId` for planner, `scope.mailboxes[role]` for worker/reviewer/qa) and pushes a `SharedInvitationRecord` (`src/domain/shared.ts:718-733`) with closed `kind: 'planning' | 'work' | 'review' | 'qa'`, `state: 'active' | 'claimed' | 'retired'`, and monotonic `eligibilityGeneration`.
- `SharedService.inbox` (`src/services/shared.ts:4704-4775`) authenticates the bearer, validates `currentSession`, calls `observeLeases` (`src/services/shared.ts:3615-3645`), filters invitations strictly by `this.role(invitation.kind) === role`, skips retired invitations and non-owned claimed invitations, and gates visibility through `eligible(...)` (`src/services/shared.ts:3905-4002`).
- `eligible(...)` enforces role grant, question blocks, replacement workspace pins, capability subsets, `selectedMemberId`, independence (`requiresDistinctReviewUser` / `independentQa`, `src/services/shared.ts:4003-4031`), and live readiness via `evaluateVerificationReadinessEligibility` (`src/domain/verification-eligibility.ts:269-353`). **Crucial #79 gap:** `eligible()` currently requires the **single** ordinary claimant (`work`/`review`/`qa`) to satisfy **all** `requiredChecksForStage` locally (`src/services/shared.ts:3925-4001`), and `evaluateStageReadinessWait` (`src/domain/verification-eligibility.ts:362-488`) returns `waiting_split_host_deferred`.
- Wake notifications flow through `this.notify(scope.scopeId)` (`src/services/shared.ts:4510-4515`), already invoked on readiness transitions in `register` (`src/services/shared.ts:3323-3325`) and `heartbeat` (`src/services/shared.ts:3429-3430`).

### 1.3 Claim & Lease / Renewal

- `SharedService.claim` (`src/services/shared.ts:4308-4509`) runs under `PoolInvitesService.enforceClaimEligibility` (`src/http/routes/pool-join.ts:27`, `src/services/pool-invites.ts:1017-1064`) for HTTP `/v1/shared/claims`, and uses sealed idempotent replay (`this.replay(credential, 'claim', ...)`, `src/services/shared.ts:3570-3584,4369`).
- Claim checks `hasRole(session, this.role(input.kind))`, invitation kind/state, `eligible(...)`, stage-specific coordinates, rejects `deliveryMode === 'evidence_only'` (`src/services/shared.ts:4348-4352`), enforces fresh QA `processInstanceId` (`src/services/shared.ts:4390-4398`), calls `chooseWorkspace` (`src/services/shared.ts:4080-4122`), and creates a `SharedAssignmentRecord` (`src/domain/shared.ts:734-773`) with `state: 'active' | 'suspect' | 'completed' | 'reviewed' | 'fenced'`, `tokenHash`, `leaseRevision: 0`, `renewSequence: 0`, `progressSequence: 0`, 60s `leaseExpiresAt`, 20s `renewBy`, `noProgressDeadlineAt`, and `continuousDeadlineAt`.
- **Crucial #79 gaps:** both `observeLeases` (`src/services/shared.ts:3615-3645`) and `chooseWorkspace` (`src/services/shared.ts:4080-4122`) iterate **only** `metadata.coordination.assignments`; neither observes side records or counts side-record capacity/quarantines. `SharedPermission` (`src/domain/shared.ts:157`), `SHARED_ROLES` (`src/domain/shared.ts:11`), and `SharedGrantInput` / `SharedGrantRecord` (`src/domain/shared.ts:290-299,385-394`) contain no check-execution or verification-bundle grant fields.
- `SharedService.renewLease` (`src/services/shared.ts:4611-4700`) validates via `currentAssignment` (`src/services/shared.ts:4516-4610`), enforces strict `expectedLeaseRevision`, `renewSequence === assignment.renewSequence + 1`, monotonic `progressSequence`/`progressDigest`, and extends the active lease inside a store transaction.

### 1.4 Handoff & Artifact Access

- On `work`, `SharedRunner` (`src/adapters/shared-runner.ts:2995-3162`) executes in this exact order:
  1. `commitEdits` (`line 2995`), `diffChangedPaths` (`--no-renames`, `line 2996`), `collectSourceManifest` (`line 2997`).
  2. `preserveCandidate` (`lines 3007-3014`, `src/adapters/candidate-preservation.ts:665-714`) writes an immutable **`local_only`** Git ref (`refs/postbox/candidates/<scope>/<run>/<task>/a<attempt>/<commitSha>`) and owner-private JSON receipt (`0o700` dirs / `0o600` file, `wx`+`fsync`+`link()`).
  3. `managed.verify` (`line 3038`, `src/adapters/worker-checks.ts:56-117`) runs local checks.
  4. **Only after checks pass:** `publishArtifacts` (`lines 3088-3109`, `src/services/pool-invites.ts:2318-2376`, `bodyLimit: 16 * 1024 * 1024` at `src/contracts/runner-pool.ts:512`; **already idempotent on byte-equal `EEXIST` snapshot**, lines `2366-2368`), `verifyArtifacts` (`lines 3125-3132`).
  5. **Only after artifacts verify:** `git push --porcelain origin <reviewedSha>:refs/heads/<branch>` (`lines 3134-3138`) and `gitState({ action: 'record_attempt' })` (`lines 3139-3149`, `src/services/pool-invites.ts:1328-1333,1383-1443`; **already idempotent** via `ON CONFLICT ... DO UPDATE ... WHERE task_attempt_git.integrated_sha IS NULL` on SQLite and `upsertTaskAttemptGit` on Memory).
- Both `uploadArtifacts` (`src/services/pool-invites.ts:2322-2327`) and `gitState(record_attempt)` (`src/services/pool-invites.ts:1329-1330`) strictly require an **active `work` assignment lease**.
- `review` runner retrieval (`src/adapters/shared-runner.ts:2518-2554`) requires shared `source` and `evidence` artifacts (`turnkeyReviewEvidence`), a retrievable `reviewedSha` for `pool.claimReview`, and `verifyArtifacts`.
- `PoolInvitesService.readArtifact` (`src/services/pool-invites.ts:2378-2398`) serves uploaded blobs over HTTP-only GET `/v1/shared/pool-artifacts/:key/*` (`src/contracts/runner-pool.ts:514-519`, `src/http/routes/pool-join.ts:122-128`) keyed by unguessable HMAC capability URL — not by bearer + scope + check lease, and absent from `createPoolJoinTools`.
- `SharedService.assignmentArtifacts` (`src/services/shared.ts:4138-4166`) returns `[]` for `planning` and `qa`, task outcomes for `review`, and dependency outcomes for `work`, validating `artifactAllowed` (URI origin allowlist, no `..` or `.git`).

### 1.5 Reporting, Stage Gates & MCP Wiring

- **Work (`outcome`, `src/services/shared.ts:5685-5811`):** Rejects `evidence_only` (`FORBIDDEN`), blocks `outcome === 'completed'` when `stageVerificationGateBlocked(metadata, 'work', taskId)` (`DEPENDENCY_BLOCKED`), validates checks/artifacts (`reviewEvidenceShared`, `lines 3717-3731`), records immutable `SharedOutcomeRecord`, sets `assignment.state = 'completed'`, sets `task.state = 'completed' | 'failed'`, and publishes `review` on `completed`. `accepted()` (`src/services/shared.ts:3732-3748`) requires `task.state === 'completed'`, `reviewEvidenceShared`, and **`producer.kind === 'work' && producer.state === 'completed'`**. Currently has **no** non-verdict deferral/resume transition.
- **Review (`review`, `src/services/shared.ts:5812-5900`):** Verifies `sourceDigest === outcome.sourceDigest`, checks `producer.userId !== credential.userId` (under `distinct_user`) and `producer.memberId !== assignment.memberId`, blocks `SHIP` when `stageVerificationGateBlocked(metadata, 'review', taskId)` (`DEPENDENCY_BLOCKED`), requires `checksPass(...)`, inserts immutable review row + `reviewBinding`, and on non-`SHIP` fences the producer and increments `task.attempt` (triggering `needs_human` on `MAJOR_RETHINK` or `task.attempt + 1 >= reviewIterationCap`). Currently has **no** non-verdict prerequisite-block transition.
- **QA (`submitQa`, `src/services/shared.ts:5557-5683`) & Delivery (`advanceDelivery`, `src/services/shared.ts:5412-5555`):**
  - `advanceDelivery` reads remote `headSha` + `treeSha` via `getIntegrationRevision`, pins `reviewedIntegrationSha` and `reviewedIntegrationTreeSha`, and publishes a `qa` invitation when `qaStage === 'required'`.
  - `submitQa` calls `validateQaSubmission(input, tree)` (`src/services/shared-qa-pr.ts:30-82`), fences and re-invites on `REVIEWER_MODIFIED_TREE`, blocks `QA_PASS` when `stageVerificationGateBlocked(metadata, 'qa')`, pushes `QaVerificationReport` to `metadata.qaReports`, and on `QA_FAIL` increments `qaAttempt`, deletes `reviewedIntegrationSha`/`reviewedIntegrationTreeSha`, and reopens integration work. Currently has **no** non-verdict prerequisite-block transition.
  - `completeRun` (`src/services/shared.ts:5376-5389`) and `advanceDelivery` (`src/services/shared.ts:5496-5514`) also fail closed on `stageVerificationGateBlocked(metadata, 'qa')`.
  - `deliverVerifiedPullRequest` (`src/services/shared-qa-pr.ts:341-420`) refuses PR creation unless `qaReport.verdict === 'QA_PASS'` for the exact `runId`/`headSha` (or `qaStage === 'off'`).
- **Recovery (`recover`, `src/services/shared.ts:6593-6760`):** Operator-only recovery of `suspect` or specific fenced assignments (`waitingOnAuthor` or `'REVIEWER_MODIFIED_TREE'` quarantine reason at `lines 6601-6610`). Any other `fenced` assignment without those quarantine reasons is ignored (`STALE_ASSIGNMENT`).
- **Persistence:** Both `MemoryStore` (`src/store/memory.ts:125,496-504`) and `SqliteStore` (`src/store/sqlite/sqlite-store.ts:970-986`) persist the entire `SharedRunRecord` (including `coordination?: SharedCoordinationState`) as a single atomic JSON payload keyed by `(tenant_id, run_id)` inside `store.transaction(...)`.
- **Actual HTTP/MCP transport wiring gaps in #79:**
  - `src/http/routes/shared.ts:70-84`, `src/mcp/tools/shared.ts:6-17`, and `createSharedBridge` (`src/mcp/shared-bridge.ts:41-121`) expose **only** `sharedCatalog` — `poolInviteContract` tools (`createPoolJoinTools`, `src/http/routes/pool-join.ts:141-202`) are **not** registered in `createSharedBridge`.
  - `SharedRunner.call` (`src/adapters/shared-runner.ts:832-875`) checks `poolOperation(operation)` (`src/adapters/shared-runner.ts:73-80`) and routes pool operations straight to `fetch(...)`, **bypassing `this.options.mcpClient` even when configured**.
  - Both `createSharedBridge` (`src/mcp/shared-bridge.ts:20,97`) and `SharedRunner.boundedBytes` (`src/adapters/shared-runner.ts:68,4108-4128`) enforce `MAX_BYTES = 1024 * 1024` (1 MiB), whereas `poolInviteContract.artifactUpload.bodyLimit` is `16 * 1024 * 1024` (16 MiB, `src/contracts/runner-pool.ts:512`).
- **Actual `probeVerificationProfile` classification in #79 (`src/adapters/verification-profiles.ts:1297-1430`):**
  - `!reaped`, `spawn_error`, `timedOut`, `outputTruncated`, non-zero exit/signal, or caught error produce `{ outcome: 'unavailable', reason: UnavailableVerificationReason, trusted: true }`.
  - Invalid JSON or missing boolean `ready` produces `{ outcome: 'unknown', reason: 'untrusted_observation', trusted: false }` (`lines 1339-1344`).
  - `ready: true` with contradictory outcome/reason produces `{ outcome: 'unknown', reason: 'contradictory_observation', trusted: true }` (`lines 1349-1357`).
  - `ready: true` failing `classifyVerificationObservation` produces `{ outcome: 'unknown', reason: classified.reason, trusted: false }` (`lines 1366-1371`).
  - `ready: false` with contradictory outcome/reason produces `{ outcome: 'unknown', reason: 'contradictory_observation', trusted: true }` (`lines 1402-1413`).
  - `ready: false` with valid `UnavailableVerificationReason` (or omitted → `'runtime_unavailable'`) produces `{ outcome: 'unavailable', reason, trusted: true }` (`lines 1414-1420`).

---

## 2. Architecture Comparison: Side Record vs. Additive Assignment Kind

| Criterion                           | (a) Typed side record on `SharedCoordinationState`                                                                                                                                                                                                                                                                                                                                                                                               | (b) Additive `'verification'` kind on `SharedAssignmentKind`                                                                                                                                  |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overloads `work` or existing roles? | **No.** Completely separate record list (`verificationJobs`) and operations.                                                                                                                                                                                                                                                                                                                                                                     | **No**, but shares the same `assignments`/`invitations` tables and `assignmentRoles` map.                                                                                                     |
| Blast radius on legacy #79 code     | **Minimal.** Zero changes to `SharedAssignmentKind`, `SharedInvitationRecord`, `withQaBinding`, `LeaseSummary`, `LeaseView`, `AssignmentView`, `BusEnvelope`, or `PoolInvitesService` review/QA guards. Only one additive state `'waiting_verification'` on `SharedAssignmentRecord.state` (strictly for opted-in C3 `work` assignments pending producer resume; see §3.7 and §4.2). C4/C5 reuse existing `'fenced'` without a quarantine entry. | **High.** Closed 4-member union is switched across `shared.ts`, `shared-schema.ts`, `pool-invites.ts`, `shared-runner.ts`, and `tests/`. Every `else` branch assumes planning/work/review/qa. |
| Legacy/unupgraded runner isolation  | **Structural.** Legacy runners only poll `inbox` and claim `planning`/`work`/`review`/`qa`; they never see or invoke check-job operations, even with matching capability tags.                                                                                                                                                                                                                                                                   | **Fragile.** Requires filtering every `inbox`, `claim`, `BusEnvelope`, and `PoolInvitesService` hook so unupgraded clients cannot receive an unknown `kind`.                                  |
| Authority separation (check-only)   | **Structural.** A verification job lease token is only valid on check-job endpoints (`verification_renew`, `verification_report`, `verificationBundleRead`). It is rejected by construction in `outcome`, `review`, `qa_submit`, `gitState`, `uploadArtifacts`, `publication`, and `plan`.                                                                                                                                                       | **Requires negative checks everywhere** because the assignment lives in `coordination.assignments` and shares `currentAssignment` / `PoolInvitesService.currentAssignment`.                   |
| Storage atomicity & migrations      | **Reuses existing atomic per-run JSON blob** in both `MemoryStore` and `SqliteStore` inside `store.transaction(...)`. Zero SQL schema migration.                                                                                                                                                                                                                                                                                                 | Same storage blob, larger diff across existing records.                                                                                                                                       |
| Producer/verdict/edit/PR immunity   | `verificationJobs` never creates a graph `Task`, never increments `task.attempt`, never writes `outcomes`/`reviewBindings`/`qaReports`, and never appears in `independentQa` or `deliveryPr` ownership checks.                                                                                                                                                                                                                                   | Risk of leaking into `assignments.some(...)` queries (e.g. `requiresLeaseRecovery`, `live`, `claimed`, `independentQa`, `recover`, `advanceDelivery`).                                        |

### Architecture Decision

Adopt **(a) typed side records on `SharedCoordinationState`** (`verificationJobs?: SharedVerificationJobRecord[]`, approved in reply `01MACTX1KH7E30N4Q1HG481TYT` #1), paired with:

- **Dedicated additive opt-in operations** on `sharedCatalog` (`verification_inbox`, `verification_claim`, `verification_renew`, `verification_report`), approved in reply #2;
- **Scoped authenticated immutable source-only bundle transfer** on `poolInviteContract` (`verificationBundleUpload` and authenticated POST `verificationBundleRead`) enforced on **both** HTTP and MCP transports (zero `.git`/metadata/secrets/user data at **ingress** and egress; **no** unfenced operator upload bypass; **no** Git bundle ingress or quarantine remote);
- **Unified lease observation, capacity accounting, and quarantine fencing** across both `assignments` and `verificationJobs`; and
- **Confirmed constrained refinements (§4.2, supervisory guidance `01MACVS0EST50KDP9DNSTVXANE`):** `SharedVerificationGrant` schema, non-circular attestation config (or coordinator-local isolated execution), source-only C3 ingress tree-diff + provisional-commit resume-push ancestry gate, ordinary C3/C4/C5 wire/state transitions (`deferred_verification` + `waiting_verification` + producer resume, `BLOCKED_VERIFICATION`, `QA_BLOCKED_VERIFICATION`, non-passable `assertion_failed` delivery), `SharedEnvironmentRepairProof` (`repairEpoch`), and `createSharedBridge`/`SharedRunner.call` routing + independent hard bundle caps.

---

## 3. Contracts & Invariants (C1a–C6)

> High-level boundaries approved in reply `01MACTX1KH7E30N4Q1HG481TYT` are recorded in §4.1. Constrained implementation refinements confirmed in supervisory guidance `01MACVS0EST50KDP9DNSTVXANE` are recorded in §4.2. Neither grants live runner authority, deploys anything, provisions live keys, or bypasses the `c0-design` independent review `SHIP` gate.

### 3.1 Minimal Storage, Grant, Wire & MCP Runner Contract

#### Domain records (`src/domain/shared.ts`)

Add optional fields on `SharedCoordinationState`:

- `verificationJobs?: SharedVerificationJobRecord[]`
- `verificationBundles?: SharedVerificationBundleRecord[]` (metadata for coordinator-verified immutable **source-only** bundles; bytes live in owner-private coordinator storage)
- `waitingCandidates?: SharedWaitingCandidateRecord[]` (C3 pre-outcome candidates awaiting side-job resolution and authenticated resume under the original producer)

Add optional fields on coordinator config / `SharedScopeRecord` (**confirmed in §4.2**):

- `environmentRepairs?: SharedEnvironmentRepairProof[]` (operator-issued monotonic `repairEpoch` records per stable `environmentId`; see §3.8)
- `verifierKeys?: SharedVerifierKeyRecord[]` (operator-provisioned Ed25519 public keys for remote verifier harness attestation; see §3.4)

```ts
/** Additive, default-off positive grant (§4.2 item 1). */
export interface SharedVerificationGrant {
  enabled: boolean;
  stages: VerificationStage[]; // explicit subset of ['work', 'review', 'qa']
  checkIds: string[]; // explicit allowlist; no wildcard '*'
  profileDigests: string[]; // explicit pinned profile digest allowlist
  allowBundleRead: boolean; // explicit check-lease read right
  allowBundleUpload: boolean; // explicit active-work-lease upload right
}

export interface SharedVerificationJobGeneration {
  generation: number; // monotonic per logical job, starting at 1
  leaseId: string;
  credentialId: string;
  userId: string;
  poolId: string;
  hostId: string;
  agentId: string;
  sessionId: string;
  sessionGeneration: number;
  processInstanceId: string;
  workspaceId?: string; // optional when isolated ephemeral scratch is used; if set, participates in workspace exclusivity/quarantine
  tokenHash: string; // sha256(leaseToken)
  claimNonceHash: string; // sha256(single-use 256-bit claimNonce issued by coordinator at claim)
  leaseRevision: number;
  renewSequence: number;
  leaseExpiresAt: string;
  renewBy: string;
  noProgressDeadlineAt: string;
  continuousDeadlineAt: string;
  probeDigest: string;
  /** Stable session-independent identity used for failed-environment exclusion (see §3.8). */
  environmentId: string; // sha256({ hostId, poolId, sandboxBoundaryId, executorRef, profileDigest, inputsDigest })
  /** Per-generation execution binding used for audit/lease checks ONLY (never exclusion). */
  attemptFingerprint: string; // sha256({ environmentId, sessionId, sessionGeneration, processInstanceId, probeDigest })
  state:
    | 'active'
    | 'passed'
    | 'assertion_failed'
    | 'unavailable'
    | 'unknown'
    | 'suspect'
    | 'fenced'
    | 'expired';
  failureReason?: VerificationReason;
  evidenceDigest?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedVerificationJobRecord {
  jobId: string; // deterministic sha256(canonicalCrewPayload(identityKey))
  runId: string;
  scopeId: string;
  stage: VerificationStage; // 'work' | 'review' | 'qa'
  target: VerificationTargetIdentity; // candidate | integrated_qa
  checkId: string;
  profileVersion: string;
  profileDigest: string;
  policyDigest: string;
  inputsDigest: string; // normalized profile inputs digest
  inputDigest: string; // canonical hash of target + check + profile + policy + inputsDigest
  requiredChecksDigest: string;
  /** Monotonic invitation/freshness counter: incremented on creation, replacement requeue, suspect fence, and supersession. */
  eligibilityGeneration: number;
  state:
    | 'pending'
    | 'leased'
    | 'suspect'
    | 'passed'
    | 'assertion_failed'
    | 'waiting_unavailable'
    | 'escalated'
    | 'superseded';
  latestGeneration: number;
  generations: SharedVerificationJobGeneration[];
  /** Retained immutable accepted receipt for exact authorized replay (see §3.4). */
  acceptedResult?: VerificationCheckResult;
  acceptedAttestation?: SharedAcceptedVerificationAttestation;
  acceptedReportDigest?: string;
  acceptedEvidenceRef?: string;
  acceptedGeneration?: number;
  acceptedAt?: string;
  /** Opaque reference to coordinator-verified immutable source-only SharedVerificationBundleRecord (distinct from local_only ref). */
  transferKey?: string;
  recovery: SharedVerificationJobRecoveryState;
  createdAt: string;
  updatedAt: string;
}
```

Existing merged #79 contracts reused directly without altering their shapes: `SharedGrantInput` (`src/domain/shared.ts:290-299`, extended only with optional `verificationGrant?: SharedVerificationGrant`), `SharedVerificationReadinessOffer` (`src/domain/shared.ts:300-310`), `VerificationCheckInputBase` / `VerificationCheckInput` / `VerificationCheckResult` (`src/domain/shared.ts:952-968`), and `VerificationCandidateReceipt` (`src/domain/shared.ts:970-976`).

#### Exact positive grant mapping (zero inference from `reconcile` or `protocolCapabilities`)

In #79, `SharedPermission` (`src/domain/shared.ts:157`) is `'operator' | 'contribute' | 'plan' | 'watch' | 'audit' | 'reconcile'`, `SHARED_ROLES` (`src/domain/shared.ts:11`) is `'planner' | 'worker' | 'reviewer' | 'qa' | 'pm' | 'dev'`, and `SharedGrantInput`/`SharedGrantRecord` (`src/domain/shared.ts:290-299,385-394`) have only `roles`, `capabilities`, `workspaces`, `maxConcurrent`, `enabled`.

Check and transfer authority is granted **solely** via the additive, default-off `verificationGrant?: SharedVerificationGrant` present on **both** `SharedCredential` (operator-provisioned ceiling) **and** `SharedGrantInput`/`SharedGrantRecord` (pool grant):

- **Default when omitted / `enabled: false`:** zero check-dispatch rights, zero bundle-read rights, zero bundle-upload rights.
- **`grantPut` subset validation (`src/services/shared.ts:1513-1570`):** rejects any pool grant whose `verificationGrant` widens `stages`, `checkIds`, `profileDigests`, `allowBundleRead`, or `allowBundleUpload` beyond the caller's `SharedCredential.verificationGrant`. Current credential AND pool grant are both required; **never widen on update or replay**.
- **No inference:** `reconcile`, `watch`, `audit`, `plan`, `operator`, ordinary `roles`, capability tags, and `protocolCapabilities` **never** imply check execution, bundle upload, or bundle read rights.
- **Check-only separation:** holding `verificationGrant` grants **zero** ordinary `roles`, **zero** `outcome`/`review`/`qa_submit`/`gitState`/`uploadArtifacts`/`publication`/`plan` rights.

#### Upgraded runner protocol opt-in (`src/domain/shared.ts`, `src/contracts/shared-schema.ts`)

- Add optional `protocolCapabilities?: string[]` to `HostRegisterInput` and `SharedSessionRecord` (omitted by legacy runners; preserved on heartbeat/readiness renewal).
- Define constant token `VERIFICATION_JOBS_PROTOCOL_V1 = 'verification-jobs-v1'`.
- **Self-declaration is never sufficient:** `protocolCapabilities` containing `'verification-jobs-v1'` is strictly a compatibility opt-in; positive current `SharedCredential.verificationGrant` + `SharedGrantRecord.verificationGrant` are mandatory on every operation.
- Runners without `'verification-jobs-v1'` fail closed on every verification-job operation even if their grants and readiness match. Legacy `HostRegisterInput` payloads without `protocolCapabilities` validate unchanged.

#### Additive operations, MCP runner wiring & payload bound parity

1. **Four additive check ops** in `sharedCatalog` (`src/contracts/shared-schema.ts`) → `src/http/routes/shared.ts` + `src/mcp/tools/shared.ts` + `createSharedBridge` (`src/mcp/shared-bridge.ts:41-121`) → `SharedService.execute`:
   - `verification_inbox` (`POST /v1/shared/verification/inbox`, `postbox_shared_verification_inbox`)
   - `verification_claim` (`POST /v1/shared/verification/claim`, `postbox_shared_verification_claim`)
   - `verification_renew` (`POST /v1/shared/verification/renew`, `postbox_shared_verification_renew`)
   - `verification_report` (`POST /v1/shared/verification/report`, `postbox_shared_verification_report`)
2. **Two additive bundle transfer ops** in `poolInviteContract` (`src/contracts/runner-pool.ts`) → `PoolInvitesService`, wired on **all three** surfaces:
   - HTTP: `registerPoolJoinRoutes` (`src/http/routes/pool-join.ts:19-138`)
   - MCP server tools: `createPoolJoinTools` (`src/http/routes/pool-join.ts:141-202`)
   - **MCP runner bridge (`src/mcp/shared-bridge.ts:41-121`, §4.2 item 6):** register `verificationBundleUpload` and `verificationBundleRead` directly from `poolInviteContract` alongside `sharedCatalog` (identical `CredentialFile` bearer injection, TypeBox input/output validation, and per-tool `maxResponseBytes`).
   - **`SharedRunner.call` (`src/adapters/shared-runner.ts:832-875`, §4.2 item 6):** route `verificationBundleUpload` and `verificationBundleRead` through `this.options.mcpClient` when configured (do **not** silently bypass to raw `fetch` via `poolOperation(operation)`). Direct HTTP remains available only when no `mcpClient` is configured or for legacy operations.
   - Endpoints:
     - `verificationBundleUpload` (`POST /v1/shared/verification-bundles`, `postbox_pool_verification_bundle_upload`)
     - `verificationBundleRead` (`POST /v1/shared/verification-bundles/read`, `postbox_pool_verification_bundle_read`) — authenticated, lease-fenced **POST** (never an HTTP-only unauthenticated GET HMAC-key URL like legacy `artifactRead`).
3. **Reconciled payload bounds (fixing the 1 MiB vs. 16 MiB mismatch, §4.2 item 6):**
   - Keep `MAX_BYTES = 1024 * 1024` (1 MiB) and all unrelated limits unchanged for ordinary JSON/control operations (`sharedCatalog` incl. `verification_inbox`/`verification_claim`/`verification_renew`/`verification_report`).
   - Share **independent hard ceiling** constants across `poolInviteContract`, Fastify routes, `PoolInvitesService`, `createSharedBridge` (`src/mcp/shared-bridge.ts:20,97`), and `SharedRunner.boundedBytes` (`src/adapters/shared-runner.ts:68,4108-4128`):
     - `VERIFICATION_BUNDLE_MAX_RAW_BYTES = 12 * 1024 * 1024` (12 MiB raw bundle bytes)
     - `VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES = 16 * 1024 * 1024` (16 MiB encoded JSON/base64 envelope, matching `poolInviteContract.artifactUpload.bodyLimit` at `src/contracts/runner-pool.ts:512`; **base64, JSON metadata, and framing overhead count toward this 16 MiB cap, so effective raw payload size is lower**)
     - Per-file & file-count caps aligned with `src/adapters/candidate-preservation.ts:40-42,375,391`: `MAX_SOURCE_BYTES = 1024 * 1024` **per file**, `MAX_SOURCE_FILES = 10_000` files, `MAX_RECEIPT_BYTES = 16_384` receipt metadata.
   - **Bound requests and responses before buffering.** `createSharedBridge` looks up `tool.maxResponseBytes ?? MAX_BYTES` per tool; `SharedRunner.boundedBytes(response, maxBytes)` takes the same contract-derived limit. Zero silent 1 MiB truncation on valid bundles.

#### Legacy compatibility

- Existing `SharedOperation` endpoints, `SharedAssignmentKind`, `SharedInvitationRecord`, `OutcomeInput`, `ReviewInput`, and `QaSubmitInput` remain fully backward compatible for non-opted-in scopes and legacy clients.
- `MemoryStore` and `SqliteStore` require no SQLite table migration; all new fields on `SharedCoordinationState` are optional and default to `undefined` for legacy runs.

---

### 3.2 C1a — Source-Only Ingress Verification & Complete Actual Diff

In #79 (`src/adapters/shared-runner.ts:2995-3149`), a `work` candidate is preserved **`local_only`** (`line 3007`) **before** checks run (`line 3038`) and is **only** pushed to `origin` (`line 3134`) after checks and artifact upload pass. Reply `01MACTX1KH7E30N4Q1HG481TYT` #3 mandates **no `.git`/secrets/user data** — enforced **at ingress**, not just inside the sandbox.

**Removed from prior draft:** `format: 'git_bundle'` private Git history ingress, alternative quarantine remote (`refs/postbox/quarantine/...`), and unfenced operator bundle upload without lease/current generation/target binding.

#### Authoritative source-only ingress & diff verification per stage

| Stage                                                  | Ingress / Source                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | How coordinator verifies complete diff, tree & producer (ZERO `.git` ingress)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | What fresh verifier host recomputes vs. trusts                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Pre-publication `work` candidate (C3, §4.2 item 3)** | Authorized producer host A uploads a **source-only** immutable delta bundle (regular files + explicit deletion list) via lease-fenced `verificationBundleUpload` bound to its active `work` lease (`allowBundleUpload: true`, exact `scopeId`, `runId`, `taskId`, `workAttempt`, `baseSha`, `commitSha`, `treeSha`, `sourceDigest`). **Rejected at ingress** if any `.git/**`, packfile, symlink, submodule, special mode, `.env*`, `.aws`, `.ssh`, credential, token, secret, or user data appears. | Coordinator starts from its **pinned `baseSha^{tree}`** (from `gitState` run pin; never caller-supplied), applies only validated regular-file entries and declared deletions onto an ephemeral Git tree index (hooks/filters disabled, never modifying refs/workdir), asserts **`computedTreeSha === claimedTreeSha`** (any omitted deletion or rename path changes `computedTreeSha` and fails closed), recomputes `sourceDigest` from the resulting regular-file manifest, runs `git diff-tree -r -M -z --raw --no-ext-diff <baseSha> <computedTreeSha> --`, binds `(originalProducerMemberId, originalProducerUserId)` strictly from the **active `work` assignment record**, and persists the immutable **source-only** bundle. **Provisional commit rule:** `commitSha` is strictly **provisional** until independent pushed-object commit/base ancestry, exact `commitSha^{tree} === verifiedTreeSha`, and `sourceDigest` binding are confirmed on C3 resume `git push` **before accepting `outcome: 'completed'` or exposing downstream results** (mismatch rejected). | Fresh host B fetches **only** the immutable source-only bundle via `verificationBundleRead`, recomputes `sha256(bundleBytes) === pinnedBundleDigest`, extracts strictly regular files under containment/`lstat`/`O_NOFOLLOW`/size/count caps, and recomputes `sourceTreeManifestDigest`. Host B **verifies** against coordinator's `coordinatorSourceAttestationDigest`. |
| **Review candidate (C4)**                              | Reuses coordinator-verified source-only `SharedVerificationBundleRecord` from C3 **and/or** reads `reviewedSha^{tree}` directly from the pushed immutable commit in the coordinator's authorized repository (`taskAttemptGit.reviewedSha`).                                                                                                                                                                                                                                                          | Coordinator verifies `reviewedSha^{tree} === treeSha`, checks `baseSha` ancestry, runs `git diff-tree -r -M -z --raw --no-ext-diff <baseSha> <reviewedSha> --`, recomputes `sourceDigest`, reads original producer strictly from immutable `SharedOutcomeRecord.assignmentId` → `SharedAssignmentRecord`, and materializes source-only bundle if not already stored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Same as C3: recomputes `bundleDigest` + `sourceTreeManifestDigest`; verifies against `coordinatorSourceAttestationDigest`.                                                                                                                                                                                                                                               |
| **Integrated QA target (C5)**                          | Reads `reviewedIntegrationSha^{tree}` directly from the coordinator's authorized integration repository (pinned by `getIntegrationRevision` in `advanceDelivery`, `src/services/shared.ts:5412-5555`). Zero caller upload.                                                                                                                                                                                                                                                                           | Coordinator verifies `reviewedIntegrationSha^{tree} === reviewedIntegrationTreeSha`, checks `baseSha` ancestor, runs `git diff-tree -r -M -z --raw --no-ext-diff <baseSha> <reviewedIntegrationSha> --`, derives monotonic QA checks, and materializes an immutable source-only QA execution bundle (zero `.git`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Same as C3: recomputes `bundleDigest` + `sourceTreeManifestDigest`; verifies against `coordinatorSourceAttestationDigest`.                                                                                                                                                                                                                                               |

**Fail closed:** a bare `local_only` receipt, a caller-supplied path list, any `.git`/metadata/secret/user-data entry at ingress, a `computedTreeSha !== claimedTreeSha` mismatch, or an unverified source bundle without pinned `baseSha^{tree}` verification **never** satisfies C1a/C2b.

#### Complete actual diff & monotonic stage policy

- Extract changed paths from immutable Git trees using `git diff-tree -r -M -z --raw --no-ext-diff <base> <target> --`:
  - Include added (`A`), modified (`M`), type-changed (`T`), deleted (`D`), and **both `oldPath` and `newPath`** of renames (`R`) and copies (`C`).
  - Validate every path via strict repo-relative containment (no `..`, `.git`, `.aws`, `.ssh`, `.env*`, absolute paths, NUL, backslashes, symlinks, submodules, or special Git modes).
- Feed verified complete actual paths into `deriveStageChecksWithActualPaths(policy, { issueLabels, plannedPaths, actualPaths, currentChecks: pinnedStageChecks(...), stage })`. Actual paths may **add** required checks and may **never remove or weaken** admission-pinned checks.
- Fail closed on untrusted/partial path lists, missing Git/attestation authority, mismatched `baseSha`/`commitSha`/`treeSha`/`sourceDigest`/`originalProducer*` or QA coordinates, disabled delivery, and `qaStage === 'off'` when mandatory QA checks or path-based QA rules apply.
- Non-opted-in legacy scopes remain unchanged. A5 stays disabled.

---

### 3.3 C1b — Logical Pending Job Identity & Persistence

- Canonical logical identity key: `(scopeId, runId, stage, normalizedTargetIdentity, checkId, profileVersion, profileDigest, policyDigest, inputsDigest)`.
- `jobId = sha256(canonicalCrewPayload(identityKey))`.
- **Strict separation:** `jobId` is immutable for a given stage/target/check/policy/input. Each claim/retry creates a new `SharedVerificationJobGeneration` (`generation = 1, 2, ...`) inside `job.generations` — never a new logical job, graph `Task`, `workAttempt`/`qaAttempt`, verdict, or PR.
- **Atomicity & idempotence:** creation/lookup runs inside `store.transaction(...)` on `SharedRunRecord.coordination.verificationJobs`.
  - Duplicate sequential or concurrent requests return the existing logical job with identical `jobId`.
  - Failed transactions roll back completely (zero orphan/partial jobs).
  - Coordinator restart (SQLite close + reopen) preserves exact `jobId`, `eligibilityGeneration`, `inputDigest`, `requiredChecksDigest`, `generations`, `transferKey`, and `recovery` state.
  - A changed target, policy digest, profile digest, or normalized inputs digest yields a **different** `jobId`; prior jobs for superseded targets transition to `superseded` (incrementing `eligibilityGeneration`, fencing any `active` generation, removing from `verification_inbox`).

---

### 3.4 C2 — Non-Circular Attestation, Receipt Acceptance, Coordinate Pinning & Anti-Replay

Unchanged `VerificationCheckResult` (`src/domain/shared.ts:952-968`) carries **no** independently verifiable executor or probe proof. **Matching pins plus an arbitrary valid SHA-256 `evidenceDigest` must NEVER suffice — even for the active lease holder.**

#### Report envelope (`verification_report`)

```ts
export interface VerificationReprobeReceipt {
  probeDigest: string;
  probedAt: string;
  expiresAt: string;
  profileDigest: string;
  inputsDigest: string;
  /** Mirrors actual #79 probeVerificationProfile classification (never collapses unknown into unavailable). */
  status: 'ready' | 'unavailable' | 'unknown';
  outcome: 'pass' | 'unavailable' | 'unknown';
  reason: VerificationReason; // Pass | Unavailable | Unknown reason matching outcome
  trusted: boolean; // from probeVerificationProfile; false for untrusted_observation etc.
  receiptDigest: string; // sha256(canonicalCrewPayload(probe output manifest))
}

export interface VerificationAttestation {
  keyId: string; // operator-provisioned verifier harness Ed25519 key (§4.2 item 2)
  algorithm: 'ed25519';
  nonce: string; // single-use claimNonce issued at verification_claim
  issuedAt: string;
  executorRef: string; // matches ApprovedProfileManifest.executorRef
  sandboxBoundaryId: string; // matches ApprovedProfileManifest.isolation.sandboxBoundary
  environmentId: string; // stable session-independent env id (see §3.8)
  inputBundleDigest: string; // exact source-only bundle digest executed
  reprobeReceiptDigest: string; // binds VerificationReprobeReceipt
  evidenceBundleDigest: string; // sha256(canonicalCrewPayload(evidenceManifest))
  attestationDigest: string; // sha256(canonicalCrewPayload(payload))
  signature: string; // ed25519 signature over canonicalCrewPayload(payload)
}

export interface VerificationReportEnvelope {
  jobId: string;
  generation: number;
  leaseId: string;
  token: string;
  result: VerificationCheckResult; // unchanged #79 type
  reprobe: VerificationReprobeReceipt;
  attestation: VerificationAttestation;
  /** Bounded structured evidence manifest matching ApprovedProfileManifest.expectedEvidence. */
  evidence: Readonly<Array<{ kind: string; digests: Readonly<Record<string, string>> }>>;
}
```

#### Minimal attestation origin (**§4.2 item 2 — confirmed refinement**)

No new standalone signing service/daemon is introduced. No live key provisioning, bypass, agent access, arbitrary signing, or trusting caller declarations is permitted; tests use **synthetic keys only**:

- **Remote verifier host harness (for cross-host C2b):** an operator-pinned per-host **Ed25519 public key** (verified using **established libraries**, e.g. Node `crypto`) configured on the coordinator (`SharedVerifierKeyRecord`: `{ keyId, publicKey, tenantId, scopeId, poolId, hostId, allowedProfileDigests, allowedSandboxBoundaryIds, expiresAt, revokedAt }`). The matching private key is loaded only by the trusted host verification harness process — **outside** the sandboxed executor, **outside** the LLM/provider process, **never** in runner prompts/MCP tool arguments, and **distinct** from the runner's HTTP bearer token. A compromised LLM/provider or stolen runner bearer token alone cannot forge an attestation.
- **Coordinator-local trusted execution (optional minimal alternative):** only for **actual local isolated execution** inside the coordinator's approved sandbox boundary (`ApprovedProbeHandlerRegistry` + `ApprovedSandboxBoundary`, `src/adapters/verification-profiles.ts:158-186`), the coordinator records an immutable server-side `TrustedVerificationExecutionRecord` directly from harness output inside the transaction (no external key needed).
- **Fail-closed default:** if neither an unrevoked trusted verifier key nor coordinator-local execution is configured for `(tenantId, scopeId, poolId, hostId, profileDigest, sandboxBoundaryId)`, the coordinator fails closed (`FORBIDDEN` / `untrusted_observation`).

#### Atomic acceptance checks inside `store.transaction(...)`

1. **Authenticated principal, positive grant & active lease fence:** valid bearer (`audience === 'shared-v1'`, unrevoked/unexpired), positive `verificationGrant` on both credential and pool grant covering `(stage, checkId, profileDigest)`, upgraded `protocolCapabilities` (`verification-jobs-v1`), active session matching `sessionId`/`sessionGeneration`/`scopeId`/`poolId`/`hostId`/`agentId`, active job generation (`gen.state === 'active'`, `job.state === 'leased'`, NOT `suspect`/`fenced`/`superseded`) matching `jobId`/`generation`/`leaseId`/`processInstanceId`/`timingSafeEqual(sha256(token), gen.tokenHash)`, unexpired lease.
2. **Exact stage & target coordinates + runtime #74 mismatch rejection:**
   - `result.stage === job.stage`, exact match on all candidate or QA identity fields (`kind`, `scopeId`, `runId`, `taskId`, `workAttempt`, `originalProducerMemberId`, `originalProducerUserId`, `baseSha`, `commitSha`, `treeSha`, `sourceDigest` OR `qaAttempt`, `integratedCommitSha`, `integratedTreeSha`).
   - For `outcome`, `review`, and `qa_submit` payloads carrying nested `verificationResults` / `checks[].verification`, runtime code MUST reject any conflict between outer envelope coordinates and nested `result.target` — explicitly closing the structural #74 QA fixture gap in `tests/contract/verification.test.ts` (`qaBase()` `attempt: 0`/`shaA`/`shaB` vs. `qaIdentity()` `qaAttempt: 1`/`shaB`/`shaC`).
3. **Non-circular attestation verification:**
   - Single-use claim nonce: `timingSafeEqual(sha256(attestation.nonce), gen.claimNonceHash)`.
   - Trust registry lookup: `keyId` exists, unrevoked/unexpired, bound to exact `(tenantId, scopeId, poolId, hostId)` of `gen`, `allowedProfileDigests` includes `job.profileDigest`, `allowedSandboxBoundaryIds` includes `attestation.sandboxBoundaryId`, and `executorRef`/`sandboxBoundaryId` match the pinned `ApprovedProfileManifest`.
   - Ed25519 signature verifies over `canonicalCrewPayload` binding: `jobId`, `generation`, `leaseId`, `nonce`, `stage`, full `target`, `checkId`, `profileVersion`, `profileDigest`, `policyDigest`, `inputsDigest`, `inputDigest`, `requiredChecksDigest`, `inputBundleDigest`, `reprobeReceiptDigest`, `reprobe.probeDigest`, `reprobe.probedAt`, `reprobe.expiresAt`, `reprobe.status`, `reprobe.outcome`, `reprobe.reason`, `reprobe.trusted`, `executorRef`, `sandboxBoundaryId`, `environmentId`, `result.outcome`, `result.reason`, `result.evidenceDigest`, `evidenceBundleDigest`, `issuedAt`.
   - Bundle binding: `attestation.inputBundleDigest === bundle.bundleDigest` for `job.transferKey`.
   - Reprobe freshness & exact classification: `Date.parse(reprobe.probedAt) >= Date.parse(gen.createdAt)`, `Date.parse(reprobe.expiresAt) > nowMs`, `sha256` receipt matches `attestation.reprobeReceiptDigest`.
   - **Strict pre-exec reprobe handling (matching `probeVerificationProfile`, `src/adapters/verification-profiles.ts:1297-1430`):**
     - **Pin divergence** (`reprobe.profileDigest !== job.profileDigest || reprobe.inputsDigest !== job.inputsDigest`): **NEVER** classify as confirmed infra `unavailable`. Classify as **`unknown`** (fail-closed, **zero** C6 replacement, **no** retry budget burned).
     - **`reprobe.status === 'unavailable'` (`outcome === 'unavailable'`, `trusted === true`, valid `UnavailableVerificationReason`):** require `result.outcome === 'unavailable'` and matching `reason`. Only this case passes `classifyVerificationObservation` with `isRetryableUnavailable === true` and qualifies for C6 `waiting_unavailable`.
     - **`reprobe.status === 'unknown'` (`outcome === 'unknown'`, e.g. `untrusted_observation`, `contradictory_observation`, or `trusted === false`):** **NEVER** convert to `unavailable`. Require `result.outcome === 'unknown'`, retain as non-retryable fail-closed `unknown` (`state: 'escalated'`, zero C6 replacement, no auto-retry).
   - **Evidence manifest verification:** `sha256(canonicalCrewPayload(evidence)) === result.evidenceDigest === attestation.evidenceBundleDigest`, and for `pass` every entry in `ApprovedProfileManifest.expectedEvidence` (`kind` and `requiredDigests`) is present and valid SHA-256. Any missing/invalid proof rejects even the current lease holder.
4. **Server-derived classification:** ONLY after steps 1–3 succeed does the coordinator pass `trusted: reprobe.status === 'ready' ? true : reprobe.trusted` (server-verified; any caller-supplied `trusted` flag on `result` is ignored/rejected) into `classifyVerificationObservation({ outcome, reason, trusted, evidenceDigest })` (`src/domain/verification.ts:124-184`). Never inspect free-text notes.
5. **Retained state & exact authorized replay:**
   - Persist `acceptedResult`, `acceptedAttestation` (storing `nonceHash`, `keyId`, `algorithm`, `attestationDigest`, `signature`, `executorRef`, `sandboxBoundaryId`, `environmentId`, `inputBundleDigest`, `reprobeReceiptDigest`, `evidenceBundleDigest`, `issuedAt`), `acceptedReportDigest = sha256(canonicalCrewPayload({ result, reprobe, attestation, evidence }))`, and immutable `acceptedEvidenceRef` (retained under §3.6 retention rules).
   - If the job is already closed for `(jobId, generation)`: re-authorize the caller (valid credential, positive grant, matching principal/scope/generation), verify the incoming report's canonical digest === `acceptedReportDigest` AND re-verify stored attestation binding → return stored receipt idempotently.
   - Any conflicting, weaker, unauthorized, or late/stale replay (including after `suspect`, fencing, expiry, or supersession) is rejected with `CONFLICT` / `STALE_ASSIGNMENT` / `FORBIDDEN` and leaves the stored receipt untouched.
6. **No auto-verdict or publication:** a passing check job updates only the job record (`state: 'passed'`). It never emits `SHIP`, `QA_PASS`, `outcome: 'completed'`, Git mutations, or a PR.

---

### 3.5 C2a — Scoped Authenticated Check Dispatch, Shared Capacity, Suspect Fencing & Wake

- Reuses existing coordinator transport (`sharedCatalog` + `SharedService.execute` + `PoolInvitesService`). **No parallel scheduling service.**
- **Eligibility** on `verification_inbox`, `verification_claim`, `verification_renew`, and `verification_report` enforces ALL of:
  1. Valid unrevoked/unexpired credential (`audience === 'shared-v1'`, matching tenant/pool/scope) with positive `verificationGrant` on both credential and `SharedGrantRecord` covering `(stage, checkId, profileDigest)` (never self-declaration alone).
  2. Upgraded runner protocol (`protocolCapabilities` includes `'verification-jobs-v1'`).
  3. Live B4 readiness via `evaluateVerificationReadinessEligibility` (`profileDigest`, `profileVersion`, `inputsDigest`, `requiredCapabilities`, unexpired probe, non-draining session bound to exact `sessionId`/`generation`).
  4. Trusted verifier key registered for `(tenantId, scopeId, poolId, hostId, profileDigest, sandboxBoundaryId)` (or coordinator-local execution).
  5. For `verification_claim`: `job.state === 'pending'`, `expectedEligibilityGeneration === job.eligibilityGeneration` (prevents claiming stale inbox entries, superseded jobs, already-leased jobs, or `suspect` jobs), and failed-environment check (§3.8).
- **Invitation freshness, retirement & exact `waiting_unavailable` vs `escalated` lifecycle:**
  - `pending` (visible in `verification_inbox`, claimable with matching `eligibilityGeneration`) → `leased` (hidden from other runners) → `passed` | `assertion_failed` | `waiting_unavailable` | `escalated` (for non-retryable `unknown`) | `suspect`.
  - Target/policy/requiredChecks change → `superseded` (`eligibilityGeneration` incremented, any `active` generation set to `fenced`, removed from `verification_inbox`).
  - From `waiting_unavailable` (entered **only** on trusted classified `unavailable` with `isRetryableUnavailable === true`):
    - If `replacementsUsed >= maxReplacements` (budget exhausted): transition `waiting_unavailable` → `escalated` and set `exhaustedEscalatedAt` **once**.
    - Else if an eligible different `environmentId` **or** verifiably repaired same `environmentId` (§3.8) is currently ready: increment `replacementsUsed`, increment `eligibilityGeneration`, clear `waitingSince`/`waitEscalatedAt`, transition `waiting_unavailable` → `pending`, and wake via `this.notify`.
    - Else (**budget remains, no eligible alternate or repaired environment is currently ready**): **remain in `waiting_unavailable`** (do **not** escalate for exhaustion, do **not** burn replacement budget). Once `nowMs - Date.parse(waitingSince) >= 1_800_000` (30 min), emit **one** wait escalation (`waitEscalatedAt`) while staying in `waiting_unavailable`, clearing `waitEscalatedAt` automatically on recovery.
- **Shared capacity accounting across BOTH record types (`heldCapacityUnits`):**
  - Replace assignment-only counting in `chooseWorkspace` (`src/services/shared.ts:4080-4122`) AND reuse the same helper in `verification_claim`:
    - Held units = all `assignments` where `state === 'active' || state === 'suspect'` (`this.held(a)`, `src/services/shared.ts:3611-3613`) **PLUS** all `verificationJobs` generations where `state === 'active' || state === 'suspect'`.
    - Ordinary assignments in `'waiting_verification'` (C3 suspended producer) or `'fenced'` (C4/C5 prerequisite release) are **not** held.
    - Enforce ALL three ceilings against the combined count: pool (`Math.min(grant.maxConcurrent, credential.maxConcurrent)`), host (`session.maxConcurrent`), and run (`scope.maxConcurrent`).
    - If a verification job specifies a `workspaceId`, check exclusivity and `quarantines` across both `assignments` and `verificationJobs` identically.
- **Suspect fencing & quarantine in `observeLeases` (`src/services/shared.ts:3615-3645`):**
  - Extend `observeLeases(metadata)` to iterate **both** `metadata.coordination.assignments` (`state === 'active'`) AND `metadata.coordination.verificationJobs` (`gen.state === 'active'`).
  - For each `verificationJob` generation with `gen.state === 'active'`: if lease/deadline expired (`leaseExpiresAt`, `noProgressDeadlineAt`, `continuousDeadlineAt`) OR `session?.status !== 'active'` OR `session.generation !== gen.sessionGeneration` OR `Date.parse(session.expiresAt) <= now`:
    - Set `gen.state = 'suspect'`, `job.state = 'suspect'`, increment `job.eligibilityGeneration`, update timestamps.
    - Push a quarantine record to `metadata.coordination.quarantines` with `assignmentId: 'vjob:<jobId>:g<generation>'`, `scopeId`, `poolId`, `hostId`, `workspaceId` (or `'vjob-scratch:<jobId>'` when ephemeral), `reason`, plus optional `recordKind: 'verification_job'`, `jobId`, `generation`. Persists atomically across restart (Memory + SQLite) and blocks reuse across **both** record types.
    - **Do NOT release capacity, do NOT requeue to `pending`, do NOT auto-takeover, and do NOT burn `replacementsUsed`.**
    - Late `verification_renew`, `verification_report`, and `verificationBundleRead` fail closed with `STALE_ASSIGNMENT`.
  - Only explicit operator recovery (extending `recover`, `src/services/shared.ts:6593-6760`) clears a `suspect` verification-job generation and its quarantine entry, marks it `fenced`, releases capacity, and requeues `pending` (incremented `eligibilityGeneration`) if non-superseded — or escalates if exhausted.
- **Readiness & capacity wake:**
  - Call `this.notify(scope.scopeId)` (`src/services/shared.ts:4510-4515`) on: job creation, replacement requeue (`waiting_unavailable → pending`), readiness transition (`register`/`heartbeat`, already wired at `shared.ts:3323-3325,3429-3430`), AND capacity release (ordinary assignment completion/deferral/fencing/recovery AND verification-job completion/operator recovery).
  - Upgraded runners wake immediately and poll `verification_inbox`; legacy runners only poll `inbox` and never see check jobs.

---

### 3.6 C2b — Scoped Source-Only Cross-Host Transfer & Bounded Isolated Execution

- **`local_only` is NOT shared:** `VerificationCandidateReceipt` (`src/domain/shared.ts:970-976`, produced by `src/adapters/candidate-preservation.ts:665-714`) with `durability: 'local_only'` proves only local retention on the producer host. Fresh hosts have zero `local_only` transfer authority and fail closed if no coordinator-verified shared bundle exists.
- **Strict source-only ingress AND egress (zero `.git`, packfiles, metadata, credentials, tokens, secrets, or user data anywhere):**
  - **Ingress (`verificationBundleUpload`):** accepts **only** a canonical source-only bundle (regular files + explicit deletion list). Rejects `.git/**`, packfiles, symlinks, submodules, special modes, `.env*`, `.aws`, `.ssh`, credentials, tokens, secrets, user data, and path traversal **at ingress** before persisting. Requires an active `work` assignment lease (zero unfenced operator bypass). Coordinator verifies exact tree diff against pinned `baseSha^{tree}` (§3.2).
  - **Egress (`verificationBundleRead`):** serves **only** the coordinator-verified immutable source-only bundle to an active non-`suspect` check lease holder. Fresh host B verifies `sha256(bundleBytes) === pinnedBundleDigest`, extracts strictly regular files (`lstat`/`O_NOFOLLOW`/canonical containment/mode/size/count checks), and recomputes `sourceTreeManifestDigest`.
- **Pre-execution reprobe (matching #79 `probeVerificationProfile`, `src/adapters/verification-profiles.ts:1297-1430`):**
  - Immediately before running the profile, the host harness runs `probeVerificationProfile` outside the sandbox/caller.
  - **If `status === 'ready'` and pins match `job.profileDigest` & `job.inputsDigest`:** proceed to bounded execution.
  - **If `profileDigest` or `inputsDigest` diverges:** do NOT execute; sign and report **`unknown`** (never `unavailable`, zero C6 auto-replacement).
  - **If `outcome === 'unavailable'` (`trusted: true`, valid `UnavailableVerificationReason`):** do NOT execute; sign and report `unavailable` with exact `reason` (qualifies for C6 `waiting_unavailable`).
  - **If `outcome === 'unknown'` (`untrusted_observation`, `contradictory_observation`, or `trusted: false`):** do NOT execute; sign and report **`unknown`** with exact `reason` and `trusted` flag (never converted to `unavailable`, zero C6 auto-replacement).
- **Approved generic executor & bounded isolation:**
  - Execute exclusively through `ApprovedProbeHandlerRegistry` + `ApprovedSandboxBoundary` (`src/adapters/verification-profiles.ts:158-186`). Zero arbitrary shell/prompt commands, zero project-specific branches in factory core.
  - Read-only input view (extracted verified source files only, zero `.git`).
  - Disposable writable scratch directory outside the read-only input.
  - No host credentials, runner bearer tokens, attestation private keys, user data, or unrestricted network (`'none'` or `'loopback_isolated'` only per manifest).
  - Bounded timeout, memory, CPU, PIDs, and output size limits.
  - Mandatory `finally` teardown deletes the disposable scratch directory on success, failure, `AbortSignal`, or crash.

#### Sources of Rights, Source Verification, Evidence Trust, Limits & Dual-Transport Enforcement

| Concern                                      | Authoritative Source & Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Uploader rights**                          | Positive `SharedCredential.verificationGrant` + `SharedGrantRecord.verificationGrant` (`enabled: true`, `allowBundleUpload: true`) **plus** an active `work` assignment lease (current session/generation, non-`suspect`, unexpired) for the exact `(scopeId, runId, taskId, workAttempt, baseSha, commitSha, treeSha, sourceDigest)`. **No unfenced operator upload bypass.** Never inferred from `operator`, `reconcile`, `watch`, `audit`, `plan`, or `protocolCapabilities`. Fail closed without proof.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Recipient rights**                         | Positive `SharedCredential.verificationGrant` + `SharedGrantRecord.verificationGrant` (`enabled: true`, `allowBundleRead: true`, matching `stage`/`checkId`/`profileDigest`) + upgraded session (`verification-jobs-v1`) + active (non-`suspect`) `SharedVerificationJobGeneration` lease matching `(scopeId, runId, jobId, generation, leaseId, tokenHash, target, inputDigest, transferKey)`. No `local_only` transfer authority.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Source verification (ingress & egress)**   | Strict source-only rejection of `.git/**`, packfiles, symlinks, submodules, special modes, `.env*`, `.aws`, `.ssh`, secrets, and user data **at ingress** before persisting. Coordinator applies validated regular files/deletions onto pinned `baseSha^{tree}` (C3) or reads `commitSha^{tree}` / `reviewedIntegrationSha^{tree}` from authorized repo (C4/C5), asserts `computedTreeSha === claimedTreeSha`, runs `git diff-tree -r -M -z --raw --no-ext-diff`, recomputes `sourceDigest`, and binds producer strictly from assignment record. C3 commit-object ancestry is verified on resume `git push` before `outcome: 'completed'`. Fresh host recomputes `bundleDigest` + `sourceTreeManifestDigest` and verifies `coordinatorSourceAttestationDigest`.                                                                                                                                                                                          |
| **Evidence trust (§4.2 item 2)**             | Non-circular Ed25519 attestation signed by the operator-provisioned host verification harness key (private key outside sandbox/LLM/provider/bearer token; no new standalone daemon) OR coordinator-local sandbox execution receipt, binding `claimNonce`, lease/generation, `target`, `inputBundleDigest`, fresh `reprobeReceiptDigest`, exact reprobe `outcome`/`reason`/`trusted`, `executorRef`, `sandboxBoundaryId`, `environmentId`, `outcome`, `reason`, and verified `evidence` manifest hash (`expectedEvidence`). Arbitrary digest + matching pins never suffice.                                                                                                                                                                                                                                                                                                                                                                               |
| **Size & retention limits**                  | `VERIFICATION_BUNDLE_MAX_RAW_BYTES = 12 * 1024 * 1024` (raw), `VERIFICATION_BUNDLE_MAX_ENVELOPE_BYTES = 16 * 1024 * 1024` (encoded JSON, matching `artifactUpload.bodyLimit` at `src/contracts/runner-pool.ts:512`), `MAX_SOURCE_BYTES = 1024 * 1024` **per file**, `MAX_SOURCE_FILES = 10_000`, `MAX_RECEIPT_BYTES = 16_384` (`src/adapters/candidate-preservation.ts:40-42,375,391`) — **independent hard ceilings**; base64/JSON/framing overhead counts toward the 16 MiB envelope cap (effective raw max lower), and requests/responses are bounded before buffering. Owner-private `0o700`/`0o600` storage (`wx`+`fsync`+`link()`). Retain immutable bundles and accepted evidence receipts while referenced by any non-terminal job or replay audit; no silent deletion during active recovery; no automatic legacy artifact import (D3 out of scope); remove only via explicit post-terminal cleanup once zero non-terminal jobs reference them. |
| **Dual-transport enforcement (§4.2 item 6)** | `verificationBundleUpload` and `verificationBundleRead` are declared once in `poolInviteContract` (`src/contracts/runner-pool.ts`), wired on HTTP (`registerPoolJoinRoutes`, `src/http/routes/pool-join.ts:19-138`), MCP tools (`createPoolJoinTools`, `src/http/routes/pool-join.ts:141-202`), **MCP runner bridge** (`createSharedBridge`, `src/mcp/shared-bridge.ts:41-121` with per-tool `maxResponseBytes = 16 MiB`), and **`SharedRunner.call`** (`src/adapters/shared-runner.ts:832-875`, routing through `mcpClient` when configured, with matching `boundedBytes(response, maxBytes)`). All paths run `parsePoolInviteInput` and delegate identically to `PoolInvitesService`. HTTP also sets `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and route `bodyLimit`.                                                                                                                                                                 |

---

### 3.7 End-to-End Handoff, Original-Producer Resume & Non-Pass Failure Delivery (C3, C4, C5)

> All additive ordinary wire and assignment transitions in this section are confirmed constrained refinements (**§4.2 item 4**, `01MACVS0EST50KDP9DNSTVXANE`). Legacy / non-opted-in runs reject all three variants unchanged.

#### Changes to `eligible()` (`src/services/shared.ts:3905-4002`)

For **non-opted-in legacy runs**, `eligible()` is unchanged. For **opted-in `verification-jobs-v1` runs**:

- Do **not** require a single ordinary claimant (`work`/`review`/`qa`) to host every stage check facility locally.
- Partition a stage's required side jobs for the exact pinned target into **three disjoint readiness states**:
  1. **Incomplete prerequisites (no trusted `assertion_failed` yet; ≥1 job is `pending`, `leased`, `waiting_unavailable`, `suspect`, `escalated`, or `unknown`):** stage review/QA invitation stays **ineligible** (`waitReason = 'waiting_on_verification_checks'` or `'waiting_on_operator_triage'` when `escalated`). Zero attempt/cap burn.
  2. **All required side jobs `passed`:** fresh independent `review` (C4) or `qa` (C5) invitation becomes eligible with `stageCheckOutcomeSummary: 'all_passed'`. Normal verdicts (`SHIP`/`NEEDS_WORK`/`MAJOR_RETHINK` or `QA_PASS`/`QA_FAIL`) remain subject to all normal gates (zero auto-verdict).
  3. **Trusted `assertion_failed` present (≥1 side job accepted with trusted `assertion_failed` for this exact target):** immediately unblock the fresh independent `review` (C4) or `qa` (C5) invitation **for non-pass failure delivery** — attaching the trusted `assertion_failed` receipt(s) and the exact status of all sibling checks (so incomplete siblings are never mistaken for passes!). **Server-side guard:** `review` rejects `SHIP` (`DEPENDENCY_BLOCKED`) and `qa_submit` rejects `QA_PASS` (`DEPENDENCY_BLOCKED`) whenever **any** required side job for that exact target is not `passed` (including `assertion_failed`, `waiting_unavailable`, `suspect`, `escalated`, or `unknown`). `deliverVerifiedPullRequest` and `completeRun` remain blocked. **This guarantees a trusted `assertion_failed` side job is never stranded while never emitting an automatic verdict.**

#### C3 — Worker delivery recovery with authenticated original-producer resume (NO synthesized completion!)

A verification check pass **never** writes `SharedOutcomeRecord`, **never** sets `task.state = 'completed'`, and **never** publishes a `review` invitation. The check bundle is **not** a substitute for `publishArtifacts` (`pool-invites.ts:2318-2376`), `git push`, `gitState(record_attempt)` (`pool-invites.ts:1328-1333`), or `producer.state === 'completed'` (`shared.ts:3732-3748`).

1. **Deferral (Phase 1):** When required check(s) on worker host A return trusted `unavailable`, host A preserves locally (`preserveCandidate` → `local_only`), uploads the **source-only** immutable delta bundle via lease-fenced `verificationBundleUpload` (active `work` lease + `allowBundleUpload: true`), and calls existing `outcome` with additive `outcome: 'deferred_verification'` + candidate coordinates + unavailable check IDs.
2. **Atomic persistence:** Inside `outcome`'s transaction, coordinator verifies the source-only bundle against pinned `baseSha^{tree}` (§3.2), asserts `computedTreeSha === claimedTreeSha`, runs `deriveStageChecksWithActualPaths`, creates `pending` `work` side jobs, and inserts `SharedWaitingCandidateRecord` in `coordination.waitingCandidates`:
   - `(waitingCandidateId, originalAssignmentId, originalProducerMemberId, originalProducerUserId, taskId, workAttempt, baseSha, commitSha, treeSha, sourceDigest, requiredChecksDigest, verificationJobIds, resumeState: 'waiting_checks')`.
   - Transitions the **C3 `work` assignment** to proposed additive state **`'waiting_verification'`** (revoking the active lease token, freeing host A's runner slot so capacity is not held, and excluded from `observeLeases` suspect sweeps and `held()`). Keeps `task.state = 'blocked'`, `waitReason = 'waiting_on_verification_checks'`. Zero `task.attempt` increment, zero `SharedOutcomeRecord`, zero `review` invitation.
3. **Resume readiness (Phase 2):**
   - When **all** required `work` side jobs for that exact candidate reach `passed` → `waitingCandidate.resumeState = 'checks_passed'`.
   - When **any** required `work` side job reaches trusted `assertion_failed` → `waitingCandidate.resumeState = 'checks_failed'`.
   - Coordinator re-arms a **producer-resume `work` invitation** pinned strictly to `originalAssignmentId`, `originalProducerMemberId`, `originalProducerUserId`, same `taskId`, same `workAttempt`, and exact candidate `(baseSha, commitSha, treeSha, sourceDigest, requiredChecksDigest)`, incrementing `eligibilityGeneration`, and wakes host A via `this.notify(scope.scopeId)`. If host A is offline/busy, the candidate waits durably with zero attempt burn and zero check re-execution (never transferring producer authority to host B).
4. **Authenticated, idempotent resume under the original producer (zero new edits, zero new attempt):**
   - Host A calls existing `claim` (`kind: 'work'`, same `taskId`, same `expectedAttempt === workAttempt`, matching session/member/user/credentials). Existing sealed replay (`this.replay(credential, 'claim', ...)`, `src/services/shared.ts:4369`) makes response loss idempotent.
   - Coordinator validates `waitingCandidate.resumeState === 'checks_passed' | 'checks_failed'` and exact `originalProducerMemberId`/`originalProducerUserId`, transitions the **same** `originalAssignmentId` from **`'waiting_verification'`** back to **`'active'`** with a **fresh lease (`tokenHash`), old tokens permanently fenced**, incremented `leaseRevision`, fresh lease deadlines, reset `renewSequence: 0`/`progressSequence: 0`, and consumes a slot under `heldCapacityUnits`.
   - Host A restores preserved local commit `commitSha` from `refs/postbox/candidates/...`, verifies `(baseSha, commitSha, treeSha, sourceDigest)` match `waitingCandidate` byte-for-byte (aborting on any edit/divergence):
     - **If `checks_passed`:** executes the exact normal #79 completion sequence under its live `'active'` `work` lease:
       1. `publishArtifacts` (`pool-invites.ts:2318-2376`; idempotent on byte-equal `EEXIST` snapshot at lines `2366-2368`),
       2. `verifyArtifacts` (`shared-runner.ts:3125-3132`),
       3. `git push --porcelain origin <commitSha>:refs/heads/<branch>` (`shared-runner.ts:3134-3138`; idempotent for exact ref),
       4. `gitState({ action: 'record_attempt' })` (`pool-invites.ts:1328-1333,1383-1443`; idempotent via `ON CONFLICT ... WHERE integrated_sha IS NULL` on SQLite and `upsertTaskAttemptGit` on Memory),
       5. **Commit-ancestry & binding gate:** coordinator verifies independent pushed-object `commitSha` has `baseSha` as ancestor, exact `commitSha^{tree} === waitingCandidate.treeSha`, and matching `sourceDigest` **before accepting completion or exposing downstream results** (rejecting any mismatch),
       6. `outcome` (`outcome: 'completed'`, `shared.ts:5732-5810`; idempotent via `this.replay`). Records immutable `SharedOutcomeRecord` with `assignmentId: originalAssignmentId`, sets `producer.state = 'completed'`, sets `task.state = 'completed'`, and publishes `review` (with C4 side jobs if required).
     - **If `checks_failed`:** calls `outcome` (`outcome: 'failed'`) preserving the trusted `assertion_failure` evidence receipt for normal failure/rework (never fabricating `completed`).
   - **Response-loss & restart safety:** `waitingCandidates`, `verificationJobs`, and `assignments` persist atomically in `SharedCoordinationState` (Memory + SQLite). A lost `claim` response replays identically via sealed ciphertext; a crash after `claim` before `outcome` is caught by `observeLeases` (normal `'suspect'` quarantine, no silent takeover); every step from `publishArtifacts` through `outcome` is idempotent for the exact candidate.
   - **#79 compatibility:** `accepted()` (`shared.ts:3732-3748`) passes **unchanged** (`producer.assignmentId === outcome.assignmentId`, `producer.kind === 'work'`, `producer.state === 'completed'`, `reviewEvidenceShared` satisfied) and `turnkeyReviewEvidence` / `claimReview` / `verifyArtifacts` (`shared-runner.ts:2518-2554`) work **unchanged**.

#### C4 — Fresh independent review recovery (reuses existing `assignment.state = 'fenced'`)

1. When a reviewer hits a missing/unavailable review verification prerequisite at runtime:
   - **Mixed observation (`findings.length > 0`):** emit normal immutable `NEEDS_WORK` preserving **ALL** substantive code findings (fencing producer, incrementing `task.attempt`, keeping historical `NEEDS_WORK` strictly immutable) and record missing check diagnostics. Never drop code findings.
   - **Prerequisite-only (`findings.length === 0`):** call `review` with proposed additive `decision: 'BLOCKED_VERIFICATION'` (§4.2 item 4). Do **not** call `insertReview`, do **not** push `reviewBindings`, do **not** increment `task.attempt`, do **not** consume `reviewIterationCap`, and do **not** fence the producer. Transition the reviewer assignment to **existing `state: 'fenced'`** with **no** quarantine entry (so `held()` releases the slot, `observeLeases` skips it, `currentAssignment` rejects late writes, and `recover` ignores it at `shared.ts:6601-6610` — **zero** new enum value needed for C4/C5!), materialize missing `pending` `review` side jobs pinned to exact candidate `(commitSha, treeSha, sourceDigest, requiredChecksDigest)`, and set `waitReason = 'waiting_on_verification_checks'`.
2. **Resolution:**
   - **All `review` side jobs `passed`:** publish a fresh independent `review` invitation (incremented `eligibilityGeneration`, bound to exact `sourceDigest`, `checksDigest`, `requiredChecksDigest`). Independence (`distinct_user`/`distinct_member`) always compares against the **original producer**. Zero auto-`SHIP`.
   - **Any trusted `assertion_failed` side job:** publish/unblock a fresh independent `review` invitation with the trusted `assertion_failed` receipt(s) and sibling check statuses attached for **non-pass failure delivery**. Reviewer emits genuine `NEEDS_WORK` (or `MAJOR_RETHINK`) preserving all findings; `SHIP` is rejected with `DEPENDENCY_BLOCKED` while any required check is not `passed`.

#### C5 — Integrated QA recovery (reuses existing `assignment.state = 'fenced'`)

1. First run `observedTreeSha === metadata.reviewedIntegrationTreeSha` check (still fencing `REVIEWER_MODIFIED_TREE`).
2. **Mixed observation (`findings.length > 0`):** preserve **ALL** findings and emit genuine immutable `QA_FAIL` (normal integration rework).
3. **Prerequisite-only (`findings.length === 0`):** call `qa_submit` with proposed additive `verdict: 'QA_BLOCKED_VERIFICATION'` (§4.2 item 4). Do **not** push `qaReports`, do **not** emit `QA_FAIL`, do **not** increment `qaAttempt`, do **not** delete `reviewedIntegrationSha`/`reviewedIntegrationTreeSha`, do **not** reopen integration work, and do **not** create/update any PR. Transition the QA assignment to **existing `state: 'fenced'`** with **no** quarantine entry (releasing slot; ignored by `observeLeases`/`recover`), ensure `pending` `qa` side jobs exist for the exact `VerificationQaIdentity`, and keep `metadata.qaState = 'in_qa'` / `waitReason = 'waiting_on_verification_checks'`.
4. **Resolution:**
   - **All `qa` side jobs `passed`:** publish a fresh independent `qa` invitation bound to exact `(integratedCommitSha, integratedTreeSha)`. `QA_PASS` and single PR delivery proceed only when all original QA and PR gates pass.
   - **Any trusted `assertion_failed` side job:** publish/unblock a fresh independent `qa` invitation with the trusted `assertion_failed` receipt(s) and sibling check statuses attached for **non-pass failure delivery**. Independent QA emits genuine `QA_FAIL` preserving all findings (reopening integration rework); `QA_PASS`, `completeRun`, and `deliverVerifiedPullRequest` remain strictly blocked (`DEPENDENCY_BLOCKED`) while any required check is not `passed`.
5. **Invalidation on SHA/tree change:** if `reviewedIntegrationSha` or `reviewedIntegrationTreeSha` changes, immediately mark all prior `qa` side jobs `superseded` (fencing any active generation, incrementing `eligibilityGeneration`) and reject any prior `QA_PASS` for the old integration. Mandatory QA and `qaStage: 'off'` fail-closed semantics are preserved.

---

### 3.8 C6 — Durable Bounded Recovery, Stable Environment Identity & Policy Defaults (Approved)

Dedicated pure domain module `src/domain/verification-recovery.ts` wired into `SharedReconciler` (`src/services/shared-reconcile.ts`) and `SharedService`:

```ts
export interface FailedVerificationEnvironment {
  /** Stable session-independent identity: sha256({ hostId, poolId, sandboxBoundaryId, executorRef, profileDigest, inputsDigest }). */
  environmentId: string;
  failedAt: string;
  failedGeneration: number;
  failureReason: UnavailableVerificationReason;
  failedProbeDigest: string;
  /** Coordinator repairEpoch observed when the failure occurred. */
  failedAtRepairEpoch: number;
}

/** Operator-only durable repair proof (§4.2 item 5). */
export interface SharedEnvironmentRepairProof {
  environmentId: string;
  repairEpoch: number; // strictly monotonic per environmentId
  repairedAt: string;
  repairedByOperatorId: string; // authenticated operator permission required
  reason: string;
  evidenceDigest: string;
}

export interface SharedVerificationJobRecoveryState {
  replacementsUsed: number; // max 1 by approved default
  maxReplacements: number; // pinned per job from approved policy default (1)
  failedEnvironments: FailedVerificationEnvironment[]; // keyed by stable environmentId (NOT session/probe!)
  waitingSince?: string; // ISO timestamp for busy/offline/no-alternate wait age tracking
  waitEscalatedAt?: string; // set once when wait exceeds 30 min; cleared on recovery
  exhaustedEscalatedAt?: string; // set once on budget exhaustion / non-retryable unknown
  lastOutcome?: VerificationOutcome;
  lastReason?: VerificationReason;
}
```

Approved policy defaults (reply `01MACTX1KH7E30N4Q1HG481TYT` #5):

1. **Replacement budget:** `1` durable automatic replacement per logical `(jobId, input)` on **confirmed infrastructure failure** (`outcome === 'unavailable'` with valid `UnavailableVerificationReason` and `trusted === true`) only. **No retry** on `assertion_failure` or `unknown` (including `untrusted_observation`, `contradictory_observation`, or divergent `profileDigest`/`inputsDigest`).
2. **Stable failed-environment exclusion & trusted repair proof:**
   - Exclusion keys on **`environmentId`** (`hostId`, `poolId`, `sandboxBoundaryId`, `executorRef`, `profileDigest`, `inputsDigest`), deliberately **excluding** `sessionId`, `sessionGeneration`, `processInstanceId`, `probedAt`, `expiresAt`, and `probeDigest`.
   - Replacement requires **either**:
     - A **different** eligible `environmentId` (not in `failedEnvironments`, with live readiness and trusted verifier key), **OR**
     - A **verifiably repaired** same `environmentId` backed by a coordinator-recorded **trusted repair proof** (`SharedEnvironmentRepairProof` issued by authenticated `operator` permission advancing `repairEpoch > failedAtRepairEpoch`, **plus** a subsequent fresh probe with `probedAt > repairedAt` returning `ready`).
   - **A changed timestamp, changed `probeDigest`, or session churn (`sessionId`/`sessionGeneration`/`processInstanceId`) alone NEVER qualifies as repaired** and fails closed.
3. **No ready alternate while budget remains:** **stay in `waiting_unavailable`** (do **not** escalate for exhaustion, do **not** burn replacement budget). Trigger `waitEscalatedAt` **once** at 30 min (`1_800_000` ms) and clear on recovery.
4. **Busy / offline eligible host:** treated as **wait**, never a failure, never consumes replacement budget or work/review/QA attempt.
5. **Suspect lease takeover:** **disallowed** — `observeLeases` marks `suspect` + writes quarantine + holds capacity (§3.5). Only explicit operator recovery may release/requeue it.
6. **Budget exhaustion / non-retryable `unknown`:** emits **one** owner escalation (`exhaustedEscalatedAt`) with sanitized diagnostics and next safe action.
7. **Durability & concurrency:** all recovery state, quarantines, and `eligibilityGeneration` persist atomically in `SharedCoordinationState` inside `store.transaction(...)`; racing reconciler sweeps or coordinator restarts produce at most one replacement and at most one escalation per job.
8. **No fabricated freshness / no stale positives / no legacy fallback.**
9. **A5 evidence-only delivery remains disabled.**

---

## 4. Approvals, Retained New Boundaries & Source References

### 4.1 Previously Approved High-Level Boundaries (Reply `01MACTX1KH7E30N4Q1HG481TYT`)

- **Question item:** `01MACK15PPQCJKJHK5448925AZ` (draft SHA256 `12e38c0016b94bd2312d7738e47512be783e16671586484c90b4a9f3bb4f62cb`)
- **Reply:** `01MACTX1KH7E30N4Q1HG481TYT` (`disposition: guidance`, relayed owner approval via parent `thr_h39za8g97m`)
- **Approved high-level items ONLY:**
  1. Architecture (a): optional typed verification job side records in existing per-run coordination JSON, atomic on both `MemoryStore` and `SqliteStore`. Do not overload ordinary assignments.
  2. Opt-in `verification-jobs-v1` session negotiation and four additive check ops (`verification_inbox`, `verification_claim`, `verification_renew`, `verification_report`), strict HTTP/MCP parity, positive current coordinator grants (never self-declaration alone), legacy unchanged, check-only lease authority.
  3. Scoped immutable bundle upload/read on **both** HTTP and MCP transports requiring explicit uploader and recipient rights, lease/current generation and exact target binding, trusted source verification, size/retention limits, containment, **no `.git`/secrets/user data**, fresh reprobe, bounded isolated execution, teardown, and no `local_only` transfer authority.
  4. C1a–C5 identity and stage fences: authoritative complete diff, monotonic checks, reject conflicting nested/envelope coordinates, trusted evidence provenance (not just supplied digest), identical authorized replay only, reject stale/conflicting, preserve candidate/review/QA/mixed findings, no auto-verdict or publication.
  5. C6 defaults: 1 durable auto-replacement per logical input on confirmed infra failure only; different eligible or verifiably repaired env (not timestamp/probe/session churn); no assertion/unknown retry or suspect takeover; busy/offline wait = 0 attempts; 1 wait escalation at 30 min (`1_800_000` ms) cleared on recovery; 1 exhaustion alert; A5 disabled.

### 4.2 Confirmed Constrained Refinements (Supervisory Guidance `01MACVS0EST50KDP9DNSTVXANE`, Attempt 2)

- **Question item:** `01MACVP162FB71287HCZDFFC02` (against draft SHA256 `b5046257894c1eeed0ab1171e9fb4e78c39173811ee60ee65d4550a7adf00752`)
- **Reply:** `01MACVS0EST50KDP9DNSTVXANE` (`disposition: guidance`, supervisory refinement review from parent `thr_h39za8g97m` under prior owner approval `01MACTX1KH7E30N4Q1HG481TYT` — **NOT** another user reply, live grant, or `SHIP`)
- **Ack / Continuation:** `ackId: 01MACVSAEG3EF93MKXM56T1T6Z`, `continuationId: 01MACVSDN3TJ2R49XH0QHHTH6D`
- **Scope limits:** Excluded paths stay out; A5 stays disabled; no permission to enable, deploy, provision live keys, or mutate live scopes; no `src/` or `tests/` edits before current independent design `SHIP`.

Confirmed constrained refinements:

1. **`SharedVerificationGrant` schema (§3.1):** default-off explicitly bounded `verificationGrant` on `SharedCredential` and `SharedGrantInput`/`SharedGrantRecord`. Current credential AND pool grant required; none implicit; **never widen on update or replay**.
2. **Non-circular attestation mechanism (§3.4):** operator-pinned per-host Ed25519 verifier config using **established libraries** for remote evidence, or trusted coordinator-local records for **actual local isolated execution only**. No live key provisioning, new standalone service, bypass, agent access, arbitrary signing, or trusting caller declarations. Verify single-use claim, target, execution, reprobe, and evidence bindings. Fail closed without proof; **test using synthetic keys only**.
3. **Source-only C3 ingress verification & resume-push ancestry gate (§3.2, §3.6):** source-only authenticated fenced ingress, authoritative complete tree reconstruction and diff from pinned `baseSha^{tree}` before execution. Claimed `commitSha` is **provisional** until independent pushed-object commit/base ancestry, exact `treeSha`, and `sourceDigest` binding are confirmed **before accepting completion or exposing downstream results**. Reject mismatch; no Git history ingress or unfenced upload.
4. **Ordinary C3/C4/C5 wire & assignment state transitions (§3.7):** opt-in deferred/blocked transitions (`deferred_verification` + `waiting_verification` + `waitingCandidates`, `BLOCKED_VERIFICATION`, `QA_BLOCKED_VERIFICATION` reusing `fenced` without quarantine). Original producer only, same identity/attempt, **fresh lease and old tokens fenced**, no response-loss duplicates. Prerequisite blocks are not verdicts. Trusted assertion failures permit genuine independent negative review/QA but never positive advancement. No automatic delivery/verdict/publication; legacy unchanged.
5. **Operator repair proof schema (§3.8):** operator-only durable `repairEpoch` (`SharedEnvironmentRepairProof`) for stable `environmentId` + subsequent fresh healthy probe. C6 limits unchanged; no churn resets or automatic suspect takeover.
6. **`SharedRunner` MCP bridge routing & reconciled bundle caps (§3.1, §3.6):** real MCP bridge parity; `12 MiB` raw, `16 MiB` encoded envelope, `1 MiB` per file, `10_000` files **independent hard ceilings**. Base64, JSON metadata, and framing overhead count toward the 16 MiB envelope cap (effective raw maximum is lower). **Bound requests/responses before buffering** and keep unrelated limits unchanged.

### 4.3 Inspected Source References (merged #79, `c2e54b8563842281135b3fcb9819a58464e9ae04`)

- `src/domain/shared.ts:11-15,157,171-186,290-310,385-411,718-773,952-978`
- `src/domain/verification.ts:124-184`
- `src/domain/verification-eligibility.ts:269-488`
- `src/domain/placement-rules.ts:937-968`
- `src/contracts/shared-schema.ts`
- `src/contracts/runner-pool.ts:505-526`
- `src/http/routes/shared.ts:70-84`, `src/mcp/tools/shared.ts:6-17`
- `src/mcp/shared-bridge.ts:20,41-121`
- `src/http/routes/pool-join.ts:19-202`
- `src/adapters/candidate-preservation.ts:11-47,375,391,444,557,665-714`
- `src/adapters/verification-profiles.ts:158-200,1203,1297-1430`
- `src/adapters/worker-checks.ts:56-117`
- `src/adapters/shared-runner.ts:68,73-80,832-875,2518-2554,2995-3162,4105-4128`
- `src/services/shared.ts:129-209,1513-1570,1847-2005,3323-3325,3429-3430,3570-3584,3611-3645,3717-3748,3905-4031,4080-4122,4138-4166,4308-4775,5181-5273,5376-5900,6593-6760`
- `src/services/shared-qa-pr.ts:30-82,341-420`, `src/services/pool-invites.ts:1017-1064,1328-1333,1383-1443,2318-2398`, `src/services/shared-reconcile.ts:1-120`
- `src/store/memory.ts:125,496-504`, `src/store/sqlite/sqlite-store.ts:970-986`
- `tests/contract/verification.test.ts` (structural #74 `qaBase()` vs `qaIdentity()` mismatch)

### 4.4 Review #1 Revisions Applied (Attempt 2)

All four P2 blocking findings from Review #1 (`01MACVF7SB4SD508Y2BSCPQP7X`, against SHA256 `68fa956d193bc0e256fab52ce3af7f11b43de0ac518c30df641bb50a7e126f63`) are resolved above:

1. **C3 original-producer resume & assignment-state reconciliation (§1.4, §1.5, §2, §3.7):** removed synthesized `outcome: 'completed'` from check passes; specified authenticated, idempotent producer resume on the same `originalAssignmentId` / `workAttempt` (zero new edits) restoring normal `publishArtifacts` → `verifyArtifacts` → `git push` → `gitState(record_attempt)` → `commit-ancestry` → `outcome` gates, including response-loss/restart safety; reconciled §2 and §3.7 (`'waiting_verification'` for C3 `work` only, reusing existing `'fenced'` without quarantine for C4/C5).
2. **C4/C5 non-pass failure delivery (§3.7):** distinguished incomplete prerequisites vs. all-passed vs. trusted `assertion_failed` present; trusted `assertion_failed` immediately unblocks independent reviewer/QA for genuine `NEEDS_WORK`/`QA_FAIL` with mixed findings preserved while keeping `SHIP`/`QA_PASS`/`completeRun`/PR strictly blocked (`DEPENDENCY_BLOCKED`).
3. **`probeVerificationProfile` classification & `waiting_unavailable` vs `escalated` (§1.5, §3.4, §3.5, §3.6, §3.8):** preserved exact `outcome`/`reason`/`trusted` from `probeVerificationProfile` (`verification-profiles.ts:1297-1430`); never converts `unknown`, `untrusted_observation`, `contradictory_observation`, or pin divergence into confirmed infra `unavailable`; kept `waiting_unavailable` whenever replacement budget remains and no alternate/repaired env is ready (30-min wait escalation distinct from budget exhaustion).
4. **Removed unapproved/unfenced paths, enforced source-only ingress & separated confirmed vs. pending boundaries (§2, §3.1, §3.2, §3.4, §3.6, §4.1, §4.2):** removed unfenced operator upload bypass, private `.git` bundle ingress, quarantine remote, and standalone signing daemon language; enforced source-only/zero-`.git`/zero-secret/zero-user-data at ingress; documented all six retained refinements in §4.2, confirmed via supervisory guidance `01MACVS0EST50KDP9DNSTVXANE` (`itemId: 01MACVP162FB71287HCZDFFC02`, `ackId: 01MACVSAEG3EF93MKXM56T1T6Z`, `continuationId: 01MACVSDN3TJ2R49XH0QHHTH6D`).
