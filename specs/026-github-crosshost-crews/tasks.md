# Tasks: GitHub multi-user cross-host crews

**Input**: spec.md, plan.md, research.md, data-model.md, security.md, contracts/, acceptance-matrix.md.

**Prerequisites**: Design task D0 exact-hash independent current-attempt SHIP and supported operator validation if installed review proof is incomplete. This file proposes future graph only; it creates no live implementation tasks. All boxes remain unchecked until actual work/review evidence exists.

**Tests**: TDD mandatory. Each production slice owns tests→causal RED→implementation→GREEN→independent review in that same task history. Do not split a deliberately failing test into a completed child. No commits/branches/PRs by members.

## Format and paths

`[ID] [P?] [Story] Description`. Paths relative to `/private/tmp/postbox-github-crews-026`; reserve canonical absolute file/build paths before writes. Contracts and design belong to D0 only. Code tasks consume accepted hashes; contract changes return to independently reviewed D0 first. General bounds quoted below come from data-model.md; schema is authoritative for exact per-operation required fields.

## Phase 1: Setup and design gate (D0)

- [ ] T001 Produce/review exact design in specs/026-github-crosshost-crews/, bind run/task/current attempt and reviewer identity to design-manifest.json and separate origin acceptance receipt (FR-017; A27). Author completion alone is not acceptance.
- [ ] T002 Verify supported current-attempt SHIP proof and every design hash before each S1–S8 edit; save gate verification in origin artifacts (FR-017; A27). Missing evidence is a blocker reported through supported crew/operator channels, never inferred from scheduler completion.

## H0 — Fixture-isolation prerequisite after accepted D0

Origin operator explicitly authorized this bounded technical prerequisite on 2026-11-13. H0 depends on accepted D0 and owns only tests/integration/crew.awareness.test.ts and tests/integration/crew-organizer.lifecycle.test.ts, plus a helper only if necessary. Move checkout fixture roots/files to unique private OS tmp roots outside all repositories/thread-storage; keep fake data.db and crew-history.json siblings consistent, preserve all behavioral assertions, close disposable handles and clean only own roots in finally. Retain actual placement evidence and focused passes for both files. Independent H0 SHIP must precede all implementation children and any full-suite invocation using those fixtures. D0 npm test is NOT RUN, not failed or passed. No test changes occur in D0. Add H0 to the live graph only through supported tools; T002 verifies its independent acceptance before child edits.

- [ ] T003 Isolate the existing fixtures in tests/integration/crew.awareness.test.ts and tests/integration/crew-organizer.lifecycle.test.ts after D0 SHIP; prove outside-repository private OS tmp placement, unchanged assertions, focused passes, safe handle/finally cleanup and independent H0 acceptance (FR-016, FR-017; H00).

## Phase 2: Foundational auth/store contract slice (S1)

Owner: configured worker, one task including independent review. Depends on accepted D0 and H0. This bounded slice provides authenticated configuration and the persistence/validation foundations; it is not claimed as the MVP.

- [ ] T004 Add executable HTTP/MCP auth/tenancy/bounds, actual shared-only/legacy-listener and legacy MCP no-token/private-read/side-effect denial, and Memory/SQLite rollback/reopen RED tests in tests/contract/shared-026.auth.test.ts and tests/integration/shared-026.store.test.ts and tests/integration/shared-026.legacy-boundary.test.ts (FR-002, FR-003, FR-014, FR-015; A03,A04,A25,A30).
- [ ] T005 Model validated schemas/entities and shared credential audience in src/contracts/shared.ts, src/domain/shared.ts, src/http/auth.ts: "IDs: nonempty, <=128 characters", "no unknown fields", capacities "integers 1..32" and digests "SHA-256 lowercase 64 hex"; provision registry out-of-band; shared-only listener, reserved shared:<collaborationId> tenant and private service capability guard deny legacy access while preserving default-tenant PR9; planner registration requires explicit role/credential/scope pool consent (FR-002, FR-003, FR-014).
- [ ] T006 Add typed store records/atomic methods in src/store/store.ts, src/store/memory.ts, src/store/sqlite/schema.ts and src/store/sqlite/sqlite-store.ts; wire scope_put/grant_put/host_register/heartbeat/status HTTP/MCP through src/services/shared.ts, src/http/routes/shared.ts, src/http/app.ts, src/mcp/tools/shared.ts and src/mcp/server.ts; guard shared tenant/resource access at legacy service entrypoints in src/services/{actors,bus,topics,requestreply,credentials,presence,reservations,crew}.ts and exclude shared records from src/services/{reaper,retention}.ts; configure listener profiles in src/config/config.ts and src/index.ts (FR-002, FR-003, FR-015). Save GREEN and current-source independent review.

## Phase 3: User Story 1 — Working shared crew (Priority: P1)

**Goal**: Useful two-pool/two-host flow; no P1 claim until S5 accepted. **Independent test**: A29 through actual HTTP/MCP, native fake GitHub and executable fake providers with both stores.

### S2 — Atomic planning/execution leases, explicit recovery, bus and review

Owner: configured worker. Depends on accepted D0 and S1.

- [ ] T007 [US1] Add causal planning/work/review claim, capacity/replay/bus/pre-claim invitation/source-review, per-process renewal and essential explicit recovery RED in tests/integration/shared-026.claims.test.ts and tests/contract/shared-026.bus.test.ts, tests/integration/shared-026.leases.test.ts and tests/integration/shared-026.recover-explicit.test.ts (FR-003, FR-004, FR-006, FR-007, FR-008, FR-011; A05–A09,A11,A12,A18,A19,A32).
- [ ] T008 [US1] Implement planning/work/review assignments, "256-bit random token", encrypted replay, current session/planningAttempt/taskAttempt/source fences, per-job lease_renew with leaseRevision/renew/progress sequence and expiry policy, essential explicit recover with expectedLeaseRevision/stop-or-isolation proof, bus atomicity, independent review/check gating and safe suspect state in src/services/shared.ts, src/services/crew.ts and src/store/{store.ts,memory.ts,sqlite/schema.ts,sqlite/sqlite-store.ts}; extend transport handlers (FR-003, FR-004, FR-006–FR-008, FR-011). Host heartbeat does not renew assignments; planner/work/review multi-lease/replay/fence races tested before S5. No timeout-only requeue. Save GREEN and independent current-attempt review.

### S3 — Admission, GitHub adapter and native projection

Owner: configured worker. Depends on accepted D0,S1,S2. This slice shares coordinator/store files; serialize with S2 edits.

- [ ] T009 [US1] Add fake HTTP GitHub admission/planning-mailbox/identity/native-ID/outbox/dashboard RED in tests/integration/shared-026.github.test.ts; two SQLite connections race admission, unknown create response and partial pagination stay uncertain (FR-001, FR-005, FR-008, FR-009, FR-015; A01,A02,A10,A14,A15).
- [ ] T010 [US1] Implement admission with retained logical coordinator mailbox/planning_request and token-fenced plan/reconcile with registry-resolved DesignAuthorization response and per-field plan data flow, plus retained work_available/review_available discovery mailboxes, typed mapping/outbox methods, scoped App token/REST adapter and single dashboard in src/adapters/github.ts, src/services/shared.ts and relevant contracts/transports/store files; enforce "tasks <=100 per plan", "dependencies <=100 per task", "human task titles <=200, descriptions <=8192" and "webhook raw body <=1MiB" when ingress added (FR-001, FR-004, FR-005, FR-008, FR-009). No credentials/real requests. Save GREEN and independent review.

### S4 — Non-BB runner and MCP bridge

Owner: second configured worker. Depends on accepted D0,S2; can run in parallel with S3 because it owns adapter/test files only.

- [ ] T011 [P] [US1] Add actual fake executable/MCP-server RED in tests/integration/shared-026.runner.test.ts and tests/helpers/shared-026.runner.ts for safe args/env/workspaces, scope-only actual planner/worker/reviewer registration/invitation discovery/claim/provider proposal/plan/outcome/review/ack, actor identity, per-job renewal, polling/ack, cancellation/errors/response loss and private isolation (FR-003, FR-014, FR-015; A23,A24,A31,A32,A34).
- [ ] T012 [US1] Implement continuously running configured CLI/MCP planner/worker/reviewer supervisor in src/adapters/shared-runner.ts and runnable src/cli/shared-runner.ts using RunnerConfiguration with local opaque workspace mapping, realpath/protected-root checks, minimal env and explicit shared artifacts; retained planning mailbox, validated PlannerProposal/control lease, copy digest/receipt/revision only from PlanningAssignment.designAuthorization, role-specific pre-claim discovery (never injected run/task IDs), host heartbeat distinct from supervised job renewal; no BB requirement or target provider calls (FR-003, FR-004, FR-014, FR-015). If shared service change needed, request supported prerequisite/ownership amendment before edit. Save GREEN and independent review.

### S5 — P1 integrated acceptance

Owner: configured verifier/worker. Depends on accepted D0,S3,S4 and all current reviews; no unreviewed predecessor shortcut.

- [ ] T013 [US1] Add full A29 RED then integrate through tests/integration/shared-026.e2e.test.ts, tests/contract/shared-026.parity.test.ts and tests/helpers/shared-026.ts: two users/pools/hosts, scope-only two-supervisor admission→bus→configured fake planner→authoritative plan/ack→work/review invitations→claims/outcomes/acks (no injected run/task IDs/manual claims or planning substitute), all 15 P1 operation pairs including explicit recovery/renewal, cross-pool review/handoff, dependent integration, existing bus ack, native projection, SQLite reopen and one readable dashboard (FR-001–FR-009, FR-014, FR-015; A09,A13,A15,A24,A25,A29,A31–A34).
- [ ] T014 [US1] Fix only demonstrated integration gaps in owned src/services/shared.ts/transports after reservations, preserve PR9 regression behavior, retain GREEN and independent exact-source P1 acceptance. Document synthetic adapter support in specs/026-github-crosshost-crews/quickstart.md only through renewed design review if contract changes (FR-016, FR-017).

## Phase 4: User Story 2 — Webhook and reconciliation automation (Priority: P2, S6)

Owner: configured worker. Depends on accepted D0,S5. Independently testable from seeded accepted P1 state without provider execution.

- [ ] T015 [US2] Add signature/dedupe/reorder/leader/outbox/rate-limit/human-edit RED in tests/integration/shared-026.reconcile.test.ts with actual fake GitHub HTTP and disposable SQLite restart/races (FR-008–FR-010, FR-013, FR-014; A14,A16,A17,A22).
- [ ] T016 [US2] Implement raw-body signed HTTP ingress, durable inbox/leader/outbox scheduling and field-ownership reconciliation in src/services/shared-reconcile.ts, src/adapters/github.ts, src/http/routes/shared.ts and store files; "inbox pages <=100; wait 0..25000ms" and no blind uncertain creates (FR-008–FR-010, FR-013). Save GREEN and independent current-attempt review.

## Phase 5: User Story 3 — Safe reconnect, recovery and graph amendments (Priority: P2, S7)

Owner: configured worker. Depends on accepted D0,S5; can be logically independent of S6, but shared store/service file ownership means serialize production edits with S6.

- [ ] T017 [US3] Add automatic host generation/reconnect/catch-up and two-prerequisite amendment RED; regress already accepted S2 explicit recovery/renewal in tests/integration/shared-026.recovery.test.ts and tests/contract/shared-026.changes.test.ts (FR-002, FR-006, FR-008, FR-011–FR-013; A08,A12,A18–A22).
- [ ] T018 [US3] Extend accepted P1 explicit recovery/renewal with reconnect automation, quarantine/capacity preservation and authorized change_request/change_decide/change_amend over existing PR9 graph primitives in src/services/shared.ts, src/services/shared-reconcile.ts, src/services/crew.ts, store/transports and src/adapters/shared-runner.ts after reservations (FR-011–FR-013). Record source/evidence and current-attempt independent review; no historical SHIP shortcut.

## Phase 6: Polish and full integration acceptance (S8)

Owner: configured verifier; independent reviewer accepts same task. Depends on accepted D0,S5,S6,S7.

- [ ] T019 Run complete acceptance matrix/regressions and inspect exact source in tests/{contract,integration}/shared-026.*.test.ts; reconcile requirement coverage, current reviews and retained logs in origin artifacts (FR-016, FR-017; A26–A28).
- [ ] T020 Reserve private build windows for bb-plugin-postbox/vendor/engine.mjs, bb-plugin-postbox/dist, node_modules/.vite and relevant generated outputs; sequentially run npm test, npm run lint, npm run build, plugin TypeScript, private engine build, private plugin build and actual bb-plugin-postbox/tests/packaged-integration.mts; fake providers only (FR-016; A26).
- [ ] T021 Obtain exact-source independent final review, leave root a reviewable candidate and release promptly held reservations; preserve design/review manifests and report supported scope plus OPEN L01–L03 in origin artifacts (FR-017). Members do not commit, push, open PRs, write real issues or deploy.

## Dependencies & Execution Order

Proposed live graph (every edge means **current-attempt independently accepted SHIP**, not worker completion): D0→H0→S1→S2; S2→S3 and S4; S3+S4→S5; S5→S6 and S7; S5+S6+S7→S8. All S1–S8 also directly depend on accepted D0 and H0 and verify the exact-hash receipt before editing. Scheduler limitations cannot waive this manual proof. S6/S7 shared production files serialize despite logical independence. S2 owns mandatory P1 explicit recovery/renewal; S7 only adds automation/change ops. S5 gates 15 P1 pairs, S8 all 18 pairs/webhook.

A missing in-scope prerequisite is a supported additive graph amendment; retain accepted task IDs/attempts/source. Owner/authority decisions remain visible. No new tasks outside supported coordinator tools, raw DB patches, live scheduler installation or retired-run reuse. Review work belongs to each same child history, never a separate GitHub issue per reviewer/turn.

## Parallel Examples

After S2 SHIP: S3 owns GitHub/coordinator/store and S4 owns runner adapter/tests (max two workers). S4 may not edit shared files without a supported ownership/prerequisite change. For US2/US3 independent test-only work can proceed in separate files, then production edits serialize. Full gates always sequential and alone in reserved build windows.

## Implementation Strategy

Design first, authenticate/store foundations, complete P1, independently validate it, then P2 increments and full offline candidate. RED and GREEN retained per task/attempt outside disposable caches. Reviewers inspect actual command/evidence/source and record current attempt. No checkboxes claim launch/release success. Live provider/host/GitHub and constitutional real-agent send/receive/ack remain separately authorized release gates; deployment is not part of this plan.

## Explicit FR ownership index

| Requirement | Owning slices |
| ----------- | ------------- |
| FR-001      | S3,S5         |
| FR-002      | S1,S2,S7      |
| FR-003      | S1,S2,S4      |
| FR-004      | S2,S3,S5      |
| FR-005      | S3,S5         |
| FR-006      | S2,S7         |
| FR-007      | S2,S5         |
| FR-008      | S2,S3,S6,S7   |
| FR-009      | S3,S5,S6      |
| FR-010      | S6            |
| FR-011      | S2,S7         |
| FR-012      | S7            |
| FR-013      | S6,S7         |
| FR-014      | S1,S4,S6      |
| FR-015      | S1,S3,S4,S5   |
| FR-016      | H0,S1–S8      |
| FR-017      | D0,H0,S1–S8   |

## 026-A1 execution supplement: S4 capability bootstrap

This independently reviewed amendment is part of existing S4/T011-T012 and S5/T013-T014; no new native task or fabricated SHIP node is created. S4 adds optional local RunnerConfiguration.capabilities, validates existing HostRegisterInput bounds, explicitly normalizes omission to [], and copies only the configured vector into initial/idempotent registration. Add meaningful real CLI/HTTP/MCP nonempty-capability RED before implementation, invalid/denied/empty compatibility controls and exact retry proof. S5/A34 must exercise the actual two-supervisor configuration path with nonempty requirements.

The historical D0 native attempt1 approval and all accepted component histories remain unchanged. Root's current-design verification binds that real base proof and archived 11 base artifacts to a separately accepted exact 026-A1 manifest/review. Before affected edits or later gates, verify the current proof, amendment manifest and current 11 artifact hashes; do not compare amended canonical bytes to the old base manifest or claim the old native verdict approved new bytes. Contract implementation stays blocked until independent amendment acceptance and coordinated adoption. Do not change this checklist merely to report progress.

## 026-A2 execution supplement: automatic initial discovery in existing S6

After exact A2 independent design acceptance and origin canonical/current-proof release, S6/T015-T016 includes the runnable scoped watcher. No new native task, graph, crew, public operation or copied design verdict is created. Native task IDs/history and S5 accepted API-admission evidence remain unchanged.

Add optional private automationCredentialFile and authenticate its real bearer with current existing normal scope/repository/permission checks. Both manual and automatic admit require watch/operator, never plan-only or reconcile-only. Projection separately requires reconcile/operator. Replace first-registry automatic identity selection. Signed events retain issue hints; bounded catch-up also discovers eligible parents without webhooks. Reuse/factor existing admission uniqueness/mailbox transaction with stable complete replay envelope and fresh remote opt-in checks. Do not create another scheduler or fake bearer from a credential hash.

Own meaningful causal tests plus correction in the same S6 attempt history. Actual startup begins with zero runs, actual configured fake GitHub and no harness admit; signed event and separate missed-event/restart paths must create one run plus retained planning_request. Test all A35-A42 alongside A01-A34 regressions, including simultaneous instances, dynamic authority/opt-in changes, private config omission/invalidity, partial scans/backoff and the exact production entrypoint. Continue bounded canonical file/cache reservations, private fixtures and sequential full gates, then same-task current-attempt native independent review/origin gate before S7.

S8/T019-T021 and future source gates consume design-current-verification-a2.json plus the immutable D0/A1/A2 lineage. The frozen initial graph's numerical34-case text is historical: final current matrix now has42 cases (A01-A42) and17 FRs, still18 pairs+webhook. Do not edit old launch briefs/native task descriptions or accepted proof files to pretend they already contained A2. Keep accepted design/checklist progress bytes immutable; report actual status in origin artifacts.

## 026-A3 exact-context correction in existing S7 attempt1

This is a separately reviewed design correction for S7-R1 within existing T017/T018, not a new native design task/verdict or crew. Root preserves canonical/archived D0/A1/A2 and actual S7 attempt0 NEEDS_WORK. R2 local ack/request continuation may proceed under its partial release without modifying A2 canonical bytes while A3 review is pending.

After exact A3 design SHIP and coordinated canonical/current-proof release, add meaningful causal duplicate-reason/context/bounded-batch tests then implement typed same-record changeRequestId+blocker notices, direct runner binding and whole-notice512KiB response batching. Add both-store HTTP/production-MCP, identity/current-role/retirement/recovery/stale-decision/partial-batch controls; preserve existing graph/review/source invariants and all prior15+3 operation behavior. Do not fabricate product RED from schema/import/setup errors or rewrite old diagnostic scripts whose assertions intentionally reproduced the defect. New desired-oracle regressions and honest output-only redirect evidence establish closure.

A3 adoption requires a cooperative source/check quiet ACK after owned commands settle, exact absolute holds for the reviewed changed artifacts plus new manifest, immediate old/new checks and all11 new canonical hashes. Keep old A1 and A2 current-proof paths immutable. Publish NEW design-amendment-a3-verification.json and design-current-verification-a3.json linking original native D0, separately accepted A1/A2 archives/reviews/adoptions, separate A3 review/application, then explicit root wire-implementation release. Old A2 canonical references resolve against design-accepted-a2 after intentional updates. No affected wire implementation or consumer checks during partial adoption/missing proof.

S7 still needs source-frozen full sequential checks and actual same-task/current-attempt independent native review+origin acceptance after both R1/R2 close. S8 consumes the new complete lineage and current42/17FR/18pairs+webhook matrix, rebuilds private engine/plugin and tests actual packaged SDK/exact final source. No native graph/task description, accepted review history, live runtime or constitutional real-agent gate is rewritten.
