# Implementation Plan: GitHub multi-user cross-host crews

**Branch**: `feat/026-github-crosshost-crews` | **Date**: 2026-11-13 | **Spec**: [spec.md](spec.md)

**Input**: Owner's 026 brief, frozen PR9 and active SpecKit templates. Proposed; independent acceptance pending.

## Summary

Extend the existing Postbox coordinator/bus with authenticated pools and remote runner sessions. Retain CrewRun/Task/Review, graph revisions, messages/deliveries and reservations as authoritative. Add grants, assignments, admission/projection mappings and inbox/outbox to the existing Store. `/v1/shared` HTTP and `postbox_shared_*` MCP call the same service. GitHub is the scope/handoff projection, never the lock. P1 executes the complete two-pool/two-host flow through actual transports and fake external services.

## Technical Context

**Language/Version**: Strict TypeScript, ESM, no `any`; Node24 at `/Users/egv/.nvm/versions/node/v24.1.0/bin`.

**Primary Dependencies**: Existing Fastify, MCP SDK, TypeBox, better-sqlite3, YAML, ULID, Vitest and Node crypto/fetch/child_process. No new dependency planned. Native fetch and spawn argument vectors implement adapters.

**Storage**: Existing Store, MemoryStore, SQLiteStore; typed transactional methods and additive schema/indexes, no separate coordinator database or 025 redesign. Disposable SQLite only during development.

**Testing**: Contract/parity/integration Vitest, actual loopback HTTP/MCP transports, fake GitHub HTTP and provider executables. Actual packaged SDK host harness when engine/plugin packaging changes.

**Target Platform**: One Node coordinator, two simulated runner hosts. CLI/MCP contributors need no BB; legacy BB adapter remains optional and unchanged.

**Project Type**: Existing service and optional plugin; no new web UI.

**Performance Goals**: MVP 2 pools/2 hosts/20 tasks, ready work visible on next poll; pages <=100 records; coalesce dashboard to latest desired revision with no unchanged-content writes.

**Constraints**: Private clone/output only; no live data/credentials/providers/GitHub. Clock-injected leases and deterministic tests. Shared authentication mandatory even if legacy authMode is local. Maximum two configured development workers.

**Scale/Scope**: P1 protocol, GitHub App REST adapter, configured CLI executor and MCP bridge; P2 automatic webhook/recovery. Advertise only tested provider adapters.

## Constitution Check

| Principle                        | Pre/post-design assessment                                                                                                                         |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| I Contract-first, dual transport | Version 1.0 contracts precede handlers; shared HTTP/MCP behavior is identical. Legacy v1 retained. Breaking shared behavior requires version bump. |
| II Identity/tenancy              | Every record scoped; actual user/pool/session retained. Dedicated audience cannot authenticate permissive legacy endpoints.                        |
| III TDD                          | Each implementation slice owns causal RED/GREEN, assertions, source hashes and retained logs; a missing import alone is insufficient RED.          |
| IV Seams and real agent          | Offline transport/store/provider seams required. Real-agent send/receive/ack remains OPEN RELEASE GATE; fakes cannot satisfy it.                   |
| V Observability                  | Correlation/request/event/attempt/source/projection identities reconstruct work; secret payloads excluded.                                         |
| VI On the bus                    | Existing bus carries assignment/review/change envelopes and acknowledgements. Remote adapter replaces spawning/waking only; no second scheduler.   |
| Quality/governance               | Exact-hash current-attempt design SHIP before code; sequential full gates and final exact-source independent review before delivery.               |

Pre-design gate permits documentation. Post-design documentary assessment is complete; independent acceptance is pending and blocks production code.

## Project Structure

### Documentation (this feature)

```text
specs/026-github-crosshost-crews/
  spec.md plan.md tasks.md research.md data-model.md security.md
  acceptance-matrix.md quickstart.md design-manifest.json
  contracts/openapi.yaml contracts/mcp.schema.json
  checklists/requirements.md
```

### Source Code (repository root, proposed)

```text
src/contracts/shared.ts
src/domain/shared.ts
src/services/{shared.ts,crew.ts,shared-reconcile.ts}
src/store/store.ts
src/store/memory.ts
src/store/sqlite/{schema,sqlite-store}.ts
src/http/{auth.ts,routes/shared.ts,app.ts}
src/mcp/{server.ts,tools/shared.ts}
src/adapters/{github.ts,shared-runner.ts}
src/cli/shared-runner.ts                 # runnable non-BB supervisor entrypoint
tests/{contract,integration}/shared-026.*.test.ts
tests/helpers/shared-026.ts
bb-plugin-postbox/tests/packaged-integration.mts
```

**Structure Decision**: Extend present services/store; adapters own transport/execution only. Resolve exact existing filenames before a task's reservation. Design task creates no production code.

## Coordination and authorization

SharedService resolves a dedicated credential to immutable SharedPrincipal, validates current scope/grants, derives internal Caller/member identity server-side, then enters existing synchronous store/crew transactions. Pools participate in a collaboration tenant by explicit grants. Filter reads by task/artifact permission. Shared credential audience is never accepted by legacy endpoints or actor headers. Credentials/prompts remain local to each runner.

A scoped contributed non-BB planner supervisor receives the durable planning mailbox message, claims run-level control on the existing bus, invokes configured fake/local provider through CLI/MCP and submits/acks the plan with that token. Planner roles/number are visible. No manual test-only planning shortcut substitutes for this lifecycle. Planner assigns task requirements and optionally an eligible member. Selection and claim use the same readiness function and atomic capacity checks. Shared runs opt into extended attempt/source/review gating without weakening PR9. Legacy reaper must not requeue a shared assignment on timeout: shared recovery owns fencing/quarantine; local crew behavior remains unchanged.

Shared-only listener registers no legacy routes/tools; reserved non-default collaboration tenants and private SharedPrincipal-bound service capabilities also guard legacy-profile access to shared records. Default PR9 local behavior remains for ordinary legacy tenants. Reaper/retention cannot mutate shared records through legacy policy. See security.md for required real-listener/default-tenant/MCP denial tests.

MCP registration resolves the versioned catalog references into self-contained object input schemas before tools/list; raw dangling catalog refs are forbidden. JSON text success/error payloads match HTTP, with MCP isError for failures. The bridge derives auth from bearer/server-provisioned session context.

Existing bus carries retained pre-claim planning/work/review invitations, post-claim confirmations and scope changes. Fresh scope-only supervisors discover run/task IDs from shared inbox, never harness injection; atomic claim revalidates all authority/readiness/source/capacity. PlanningAssignment returns registry-resolved DesignAuthorization so PlanInput digest/receipt/revision have an authenticated reachable source. Existing bus carries these envelopes under the same transactional truth. Shared inbox/ack wrapper restricts recipient, session, attempt and envelope kinds; credentials cannot fetch generic inbox or send arbitrary bus traffic. State, message and delivery commit together; wake after commit. Acknowledgement never means task acceptance.

## Transactions, retries and fencing

Admission unique key is `(tenant, installationId, repositoryId, parentIssueId)`. Store transaction/withCrewTransaction protects plan, claim, capacity, outcome, review, graph patch, bus messages and outbox. Writes carry requestId/correlation ID/payload fingerprint and expectedRevision where applicable. Current authority/fencing precedes cached results; exact valid replay returns saved result without lease renewal, changed payload conflicts, revocation/supersession denies even a previously successful request.

Planning, work and review claims use random 256-bit secrets, stored hash, bound session generation/task attempt/workspace. To recover the same token after response loss, persist encrypted response envelope under an externally configured coordinator key, never plaintext logs. Key loss becomes visible UNCERTAIN/recovery, not a second token. Completion fixes source/check/evidence digests and exactly one granted source artifact whose canonical SourceManifest digest matches sourceDigest; independent reviewer verifies the actual referenced file bytes/check evidence. Host heartbeat renews only session presence; lease_renew separately compares assignment leaseRevision/process identity and renew/progress sequences, returns expiry/deadlines and races atomically against recovery/re-registration. Essential explicit recovery and renewal are P1/S2; automatic reconnect is P2/S7.

Review has its own assignment token (`kind=review`), consumes capacity and binds current completed attempt/source; reviewer must differ in user AND agent/member identity from worker. Cross-pool review in P1 demonstrates actual independence.

Graph revision fences control mutations; assignment/session/attempt generations fence execution. Independent task outcomes need no global revision but compare current assignment/attempt. Integration is an explicit final task depending on every required child. Parent done requires its independent SHIP, checks and no unresolved required blocker/uncertain projection.

## GitHub and human reconciliation

Injected App token source verifies installation/repository/opt-in. Native add-child and blocked-by calls use numeric issue IDs. MVP attaches existing issues only within the allowed repository, not already owned by another run/parent. Unsupported native relationships fail visibly; labels do not emulate dependencies.

Persist outbox intent/stable marker before remote create. Unknown non-idempotent create response becomes uncertain. Paginated readback verifies marker/repository/app creator: one match adopts; multiple need decision; zero after unknown remains uncertain unless authorized proof establishes no write. Lease expiry never proves old HTTP write stopped. Known-object PATCH is readback/retry safe; PR creation uses the same uncertainty rule if enabled (P1 normally records supplied granted PR/evidence references).

Dashboard is one recorded app-owned comment with escaped Markdown, marker/content hash. Coalesce to latest revision; serialize writes; no identical-content update. Deletion/ownership-marker editing triggers repair decision, never new-comment spam. Preserve human title/body; scope/dependency edits become change requests. Close/reopen has no acceptance effect. Opt-out/revocation forbids new execution/writes and quarantines active work for safe recovery; preserve history.

## Design acceptance and governance

Design task `01M7A0GFFPQ7ABJR9D6HZ8VS5E:design-026` author rework claim returned attempt `1`; independent attempt-0 NEEDS_WORK/source receipts are retained. Manifest hashes authored artifacts except itself; author receipt hashes the manifest. Reviewer independently verifies bytes and records own member/thread, same run/task/attempt, decision, evidence and manifest SHA-256 in a separate receipt before supported crew_submit_review. Author never writes acceptance evidence.

Installed tools omit some review history/expectedAttempt fields. Operator must validate current-attempt review through supported authoritative evidence and supply a verification receipt if needed. Implementation remains blocked until proven, even if scheduler treats completed as enough. Every child verifies review identity/attempt/all hashes before editing. Changed design/contract requires renewed independent review of the design task. tasks.md is a proposed graph, not live submission. Amendments preserve task IDs, attempts, accepted source and history; no fabricated tasks or raw DB edits.

Only configured Codex roles, max two development workers; no extra crew. Reserve canonical absolute files/build windows, release promptly. RED/GREEN and gate logs go to authorized origin artifact directory. Test fixture roots instead use private OS tmp outside repositories and thread-storage.

## H0 — bounded fixture-isolation prerequisite

Origin operator disposition (2026-11-13, @thread:thr_akc86pichj) confirms existing tests create checkout fixtures. D0 records npm test as NOT RUN, not pass or executed RED. After accepted D0, H0 exclusively owns tests/integration/crew.awareness.test.ts and tests/integration/crew-organizer.lifecycle.test.ts (plus a helper only if necessary). Move both process.cwd mkdtemp roots and fixed crew-history.json/data.db mock siblings to unique private OS temp roots outside all repositories/thread-storage; preserve behavioral assertions, close disposable handles and finally clean only owned fixtures. Demonstrate actual placement and focused passes, then obtain independent H0 acceptance. Every implementation child and any affected full-suite invocation depends on accepted H0. This is test preparation only, no production code permission ahead of D0. Full sequential gates remain required after integration.

## Validation and delivery

Acceptance cases and commands are in acceptance-matrix.md and quickstart.md. Each implementation child includes independent review in its own history. After integration reserve outputs and run **sequentially**: npm test, npm run lint, npm run build, plugin TypeScript, private engine bundle, private plugin build, actual packaged SDK host harness. Use local binaries, no npx download. Record command/exit/source/Node/task/attempt/fake boundary in bounded logs. Root alone prepares final exact-source commit/draft PR; members never commit/push/write GitHub/install/reload/migrate live data.

## Complexity Tracking

| Deviation / mechanism                          | Why needed                                                  | Simpler alternative rejected because                                                                         |
| ---------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Real-agent seam deferred to authorized release | Launch prohibits target-provider/real-host/GitHub execution | Synthetic success cannot satisfy constitution IV; gate remains OPEN and release/runtime completion withheld. |
| Non-BB runner adapter                          | Explicit product requirement                                | Requiring BB violates scope; adapter still uses existing bus/tasks.                                          |
| Dedicated credential audience and grants       | Legacy local actor header is permissive                     | Reuse allows spoofing and cross-user access; legacy auth behavior remains intact.                            |
| Encrypted claim replay envelope                | Same secret needed after lost response                      | Hash alone cannot recover it; issuing another silently changes authority. Node crypto suffices.              |
| Uncertain external-write state                 | GitHub create has no assumed idempotency guarantee          | Blind retry duplicates objects; leader timeout cannot cancel old requests.                                   |

No constitution amendment or other deviation is authorized. Design acceptance approves offline development, not the release gate.

## Contract phases and operational sequence (D2–D4)

| Phase | Available HTTP/MCP operations                                                                                                                                                                                             | Acceptance gate                                                                                                                                                                                          |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1    | scope_put, grant_put, host_register (including designated planner), heartbeat, admit, plan, claim (planning/work/review), lease_renew, outcome, review, recover, reconcile (explicit), status, inbox, inbox_ack: 15 pairs | S5 validates ALL 15 pairs and complete admission→bus→actual configured fake planner→plan→work→review→integration flow; explicit stop/isolation recovery and multi-period renewal already accepted in S2. |
| P2    | change_request, change_decide, change_amend: 3 additional pairs; signed webhook HTTP only; automatic inbox/outbox/reconnect policies                                                                                      | S6/S7 then S8 validate all 18 pairs plus webhook/final acceptance matrix.                                                                                                                                |

Schema catalog marks deliveryPhase and OpenAPI x-delivery-phase. P1 tools/list advertises only implemented P1 tools; P2 routes are absent/structured NOT_FOUND until their slice, never stub success. Existing request/response semantics remain version 1.0 because no version has shipped or been accepted; attempt-1 design must receive new exact-hash independent review. S5 does not claim P2 parity or final release acceptance.

S1 owns shared-only listener/service isolation and planner-capable registration. S2 owns planning/execution claims, per-process renewal and ESSENTIAL EXPLICIT recovery with causal tests. S3 owns admission/mailbox/plan projection; S4 owns runnable non-BB supervisor/CLI/MCP planner and worker/reviewer profiles. They meet at S5. S7 adds reconnect automation and graph amendment ops only; explicit recovery cannot first appear after P1. The control plane uses existing bus/storage, not new external execution state.

D2 bootstrap trace is normative in data-model.md: scope-only private configuration→authenticated registration→role-specific retained planning/work_available/review_available mailbox invitation→atomic token claim→actual provider proposal/execution/review→outcome/decision→authorized ack. No pre-claim invitation requires an assignment ID. Both supervisors must autonomously learn all IDs through bus/transport in S5; manually supplying run/task IDs or claims is not acceptance. Planning claim returns exact DesignAuthorization from trusted registry; table maps every required PlanInput field to config/constants or real response/provider proposal. S3/S4/S5 own this complete path and A34 validates missing/revoked/mismatched/current registry proof.

Shared-only unknown legacy paths and invalid requests use structured Error/correlation responses without reflecting bearer/token/private payload values; internal failures use INTERNAL. No shared data is exposed through default Fastify unknown-route/error prose.

## 026-A1: capability bootstrap and design-proof lineage

S4 exposed that the strict private RunnerConfiguration lacked a capability source although HostRegisterInput requires a capability vector before scope discovery. Add only optional top-level capabilities with the existing registration bounds and omitted->[] normalization. Keep one logical supervisor advertisement across role profiles, no untrusted inference, unchanged server ceilings, 55 named definitions, 18 operation pairs and all existing phase boundaries. This additive optional field preserves old capability-free configuration and the unshipped 1.0 operation contracts; no HTTP/MCP operation shape/version change or new provider/host permission is introduced.

Root authors the exact amendment; an existing independent OpenAI review thread accepts its specification/plan/schema bytes before affected code. The original D0 run is terminal and its native SHIP remains attached only to the archived base source. The already reviewed execution handoff permits independently reviewed corrections under this installed graph limitation. This is a bounded clarification of that handoff: do not reopen/review-mutate the terminal task, fabricate a design node/crew verdict, or treat S4 completion as design acceptance. A separately labeled amendment receipt records its actual reviewer/thread and source hashes; actual S4 implementation still requires its own current-attempt native review.

Root publishes a current-design proof only after exact independent acceptance and coordinated canonical adoption. Verification checks immutable base native proof/archive, accepted amendment receipt/manifest and all current artifact bytes. Base design-manifest.json remains historical and immutable; design-manifest-a1.json describes current source. Workers acknowledge the new lineage and use a short cooperative source/validation quiet window for adoption; engine/run state is not paused or upgraded. Until publication, affected capability code waits while unaffected work may continue. Later contract changes require renewed independent acceptance. S4/S5 cases above and final full sequential/package/live gates remain blocking.

| Added mechanism                               | Reason                                                              | Simpler alternative rejected                                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Explicit optional local capability selector   | Fresh supervisors must advertise real capabilities before discovery | Role/provider inference and issue-derived registration cannot represent arbitrary scope requirements safely.                    |
| Append-only amendment proof after terminal D0 | Installed engine cannot amend the finished design graph             | Rewriting native approval/source, fake task acceptance or runtime replacement would violate retained history and runtime holds. |

## 026-A2 implementation and proof supplement

S6/T015-T016 now closes scoped discovery -> authenticated existing admit -> native mailbox/planning_request, before projecting existing runs. This is the original feature's remaining integration obligation, not a new public API or a new crew. S5's accepted API-admission/production-bridge evidence stays immutable and is not recast as automatic-trigger acceptance. Keep S7 production serialized after accepted S6.

Implement optional private automationCredentialFile and normal delegated-bearer authentication for automatic watch and reconcile. Replace the interim first-registry-reconciler selection; no hash-based auth bypass or synthesized privileged actor. Omission preserves manual P1 and leaves verified hints pending rather than granting automatic writes. Use explicit existing watch/operator and reconcile/operator permission subsets; correct plan-only admission against existing security with causal controls. Existing private HMAC origin secret and the delegation file are independent inputs.

Before affected code, independently accept the exact A2 documents/manifest and coordinate private canonical adoption. Preserve base D0, A1 and all component source/reviews. Old design-current-verification.json is already pinned immutable A1 evidence: DO NOT overwrite it. Verify its old11 artifacts in design-accepted-a1 after A2 changes canonical files. Publish a new design-current-verification-a2.json chaining original native D0 archive, separately reviewed/applied A1, A1 archive and independently reviewed/applied A2/current11. Earlier proof files retain exact bytes. Root's explicit current A2 release supersedes obsolete canonical-A1 hash checks; it does not forge a new native D0 verdict.

Use a cooperative S6 source/validation quiet acknowledgement, exact absolute reservations for seven changed Markdown files and new A2 manifest, immediate old/new hash checks, then verify all11 canonical A2 artifacts before atomic new-proof publication and release. No affected implementation or consumer validation during partial adoption/missing proof. Resume other unchanged technical work only under the stated source/validation window. No runtime pause/install/migration is part of this process.

Causal gates: actual private-config production startup with zero runs; signed eligible-issue trigger without manual admit; missed-webhook/restart catch-up; two instances/duplicates; credential and scope revocation during I/O; plan/reconcile-only denial; incomplete/rate-limited discovery; unchanged stable replay and ambiguity controls. S8 connects the trigger to actual scope-only supervisors and checks all42 acceptance cases,18 pairs+webhook. Public schemas remain byte-identical; use only fake GitHub/providers, disposable data and private outputs. Real host/account/provider/GitHub/constitutional/deployment gates remain OPEN.

## 026-A3 implementation/adoption supplement for existing S7

S7-R1 exposed an actual missing planner context link: ControlBusEnvelope has exact changeRequestId but RunView has no request index, and strict TaskView.Blocker has no request ID. The runner's reason-equality reconstruction cannot disambiguate two requests. Add the EXISTING Blocker as a conditional required property of change_request ControlBusEnvelope, forbid it on other control kinds, and populate it from the same exact current authorized request record. Consume that snapshot directly in the runner; summary remains display-only. No new operation/definition/role/config or global task-identity encoding is justified.

Source work belongs to the SAME S7 attempt1: typed shared/domain/inbox output, runner and actual HTTP/production-MCP regressions. Keep the R2 exact pending ack/request repair independent while A3 design is reviewed. Do not implement the new R1 wire field or canonical schema before exact independent design acceptance, coordinated adoption and new origin proof/release. Preserve prior S7 NEEDS_WORK and every accepted D0/A1/A2/S1-S6 source/review history.

Validation adds duplicate-reason independent requests, same-content/distinct IDs, reverse/repeated notices, current-control retirement/recovery and stale decision/revision controls; malformed/missing/cross-kind contexts fail closed before provider work. Test JSON/OpenAPI/runtime-schema parity and both real transports. Maximum-context batches honor512KiB serialized InboxView bodies and existing1MiB consumer bounds; excess whole notices remain pending, later polls/acks drain them without lost identity or implicit retirement. Existing schema/count/error/idempotency and all42 cases remain required. R2 tests exhaust two or more inline ack response losses then recover on later turns, with no duplicate outcomes/providers or rotating envelopes.

Protocol version1.0 is still an unshipped candidate. The new conditional change-notice field is an intentional wire revision requiring coordinated candidate server/runner/bridge/schema validation; no mixed old experimental consumer compatibility or installed/live adoption is claimed.18 pairs/55 definitions/17 FRs/42 cases remain. Historical A1/A2 statements that public schemas stayed unchanged apply to those amendments, not this new one.
