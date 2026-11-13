# Research and decisions — 2026-11-13

This research is design input, not execution evidence. Repository facts were inspected read-only in this clone; external references are official GitHub documentation accessed on the date above. No credentialed GitHub calls or provider launches occurred.

## R1 — Extend the existing bus and coordinator (FR-004, FR-006, FR-007)

**Decision**: Extend Store, CrewService readiness/transactions and server-generated bus messages. Remote runner is a spawn/wake adapter, not a second executor state machine.

**Rationale**: `src/services/crew.ts` already implements task claims, outcome, current-attempt reviews, graph amendments and bus wakes. `src/store/store.ts` supplies synchronous transactions/afterCommit and `withCrewTransaction`; SQLite schema has review attempts and graph revisions. Shared runs need token/session/source/capacity fences and safe reaper handling, not duplicated tasks.

**Alternatives considered**: GitHub labels/assignees as locks (non-atomic); separate remote scheduler/database (competing truth); independent pool coordinators writing disconnected state (unbounded conflict resolution). Rejected. Single coordinator durability is the MVP authority; replicated coordinator consensus is outside scope.

## R2 — Dedicated shared authentication (FR-002, FR-014)

**Decision**: New `shared-v1` credential audience, pool grants, immutable identity resolution and role/resource checks on every operation/replay. Explicit server bootstrap registry; no anonymous account bootstrap.

**Rationale**: Existing `src/http/auth.ts` intentionally trusts x-postbox-actor in local mode; multi mode binds bearer to tenant/actor. Neither alone encodes actual external user/pool/host grants. Shared credentials cannot be rows accidentally usable on legacy routes. Same service guards HTTP/MCP; generic unrestricted bus access is not exposed to runners.

**Alternatives considered**: Unverified actor header; one global operator token shared with all hosts; tenant membership as permission to all pool assets. Each permits impersonation or data exposure. Retain legacy PR9 behavior and add explicit shared boundary.

## R3 — Native GitHub hierarchy/dependencies (FR-001, FR-005)

**Decision**: Configured GitHub App with installation/repository-scoped authority; native sub-issue and blocked-by REST calls. Pin configurable API version, default `2026-03-10` as shown in current official examples; fake server asserts version header. Capability check fails visibly if target GitHub lacks required API.

**Rationale**: [Sub-issue API](https://docs.github.com/en/rest/issues/sub-issues) documents `POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues` with numeric `sub_issue_id`. [Dependency API](https://docs.github.com/en/rest/issues/issue-dependencies) documents `POST .../dependencies/blocked_by` with numeric `issue_id`. Issue number and ID differ; adapter retains both. MVP restricts attachments to same configured repository, never replaces another parent automatically.

**Alternatives considered**: Labels/body links as dependency substitutes; issue per turn/review/retry; all existing foreign issues eligible by tag. Rejected by product model and authority requirements.

## R4 — GitHub authentication and untrusted events (FR-010, FR-014)

**Decision**: Installation token source stays inside coordinator; verified raw-body HMAC for webhook; event triggers current-state read under scoped App authority.

**Rationale**: [Installation authentication](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation) binds requests to installed repository permissions. [Webhook validation](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) requires signature comparison over raw payload. Transport authenticity does not confer actor/scope authority; event body is untrusted data.

**Alternatives considered**: Accept event sender/actor header as authorization; parse then reserialize before signature; copy App token to contributors. Rejected.

## R5 — Durable outbox and uncertain external writes (FR-008, FR-009)

**Decision**: Stable projection marker, persisted intent, known-object update/readback; unknown creates stop at uncertain until verified/adjudicated. Serialize per integration/parent and retain remote observations after stale leader response.

**Rationale**: [Issue API](https://docs.github.com/en/rest/issues/issues#create-an-issue) and [comment API](https://docs.github.com/en/rest/issues/comments#create-an-issue-comment) expose create/update operations; this design does not assume a create idempotency key. The marker is our reconciliation convention, not a GitHub guarantee. [REST best practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api) recommend serial requests, conditional reads and respecting rate-limit backoff. Durable nextAttemptAt plus injected clock avoids blocking sleeps and allows restart.

**Alternatives considered**: Retry every timeout; trust expired leader as proof no request is running; search only first page; overwrite latest human text. All can duplicate/lose work. Even zero marker matches after unknown response does not prove no create occurred.

## R6 — Session/attempt/source fences and safe recovery (FR-006, FR-007, FR-011)

**Decision**: Bound opaque tokens, current generation/attempt, immutable source/checks, independent reviewer token. Suspect host holds unsafe capacity/workspace quarantine; recovery requires verified stop or distinct isolated workspace. Re-register does not resume blindly.

**Rationale**: PR9 task attempt prevents a historical review from releasing a newer task, but alone does not prove a remote process stopped or bind result source. Different roles under one user are not independent review. Persist encrypted token-bearing replay response to recover response loss without silently issuing new authority; key loss is visible uncertainty.

**Alternatives considered**: Timeout-based requeue; claim response hash-only storage; any reviewer-role actor may review own user; source changes after SHIP. Rejected. Process cancellation cannot be inferred from network liveness.

## R7 — Contract and test architecture (FR-015, FR-016, FR-017)

**Decision**: OpenAPI 3.1 with explicit schemas and version 1.0; MCP input/output schemas mirror named HTTP operations. Existing TypeBox/runtime validation can derive from these without a new validation package. Actual HTTP, MCP SDK, SQLite file/reopen, fake GitHub HTTP and executable fake runner seams are required.

**Rationale**: Existing `tests/contract/harness.ts` supports linked MCP/HTTP parity; `bb-plugin-postbox/tests/packaged-integration.mts` loads actual packaged dist/server.js through SDK fake host and explicitly detects provider spawns. Existing package scripts provide test/lint/typecheck and engine bundle. Local dependencies already exist; do not install.

**Alternatives considered**: Direct mocked service-only tests; fixture SHIP as end-to-end acceptance; missing-import RED; JSON snapshots mirroring implementation. Insufficient causal evidence. Test helpers can set initial identities/state, but acceptance transitions must use actual authenticated transport operations.

## SpecKit and governance notes

Read repository speckit-specify/plan/tasks/analyze skills. Resolved spec/plan/tasks/checklist through active `.specify/scripts/bash/resolve-template.sh`; evidence stores exact resolved templates. `.specify/feature.json` already points to reserved 026; no branch/config change is needed. setup-plan/setup-tasks run with feature persistence disabled. No extensions.yml exists, so no hooks execute. Source directory for MemoryStore is `src/store/memory.ts`.

Skill suggestions to dispatch research subagents, commit after tasks or deploy a demo are superseded by this crew's explicit only-installed-tools/no-extra-agents/no-commit/no-deploy instructions. Research performed by assigned analyzer, independent reviewer separately accepts design. Constitution remains unchanged. Real-agent round-trip is a documented later release gate, never asserted from fake transports.

## R8 — Existing fixture placement and H0

Read-only inspection found tests/integration/crew.awareness.test.ts:124,177 uses process.cwd for mkdtemp, while crew-organizer.lifecycle.test.ts:202,249 writes fixed checkout history and mock DB siblings. Origin operator confirmed and explicitly scoped H0 after accepted D0: move those fixtures to private OS tmp, preserve assertions/siblings, prove placement and focused passes, close/cleanup own fixtures. H0 independent acceptance precedes implementation/full suite. D0 test baseline is NOT RUN; schema/lint/no-emit checks remain valid documentary validation. No production/test patch is made ahead of design.

## R9 — Attempt-0 review remediation (D1–D4)

Independent reviewer receipt reviewer-design-026-attempt-0.json records NEEDS_WORK for exact manifest 1d8e1ed75a8cc1102c19ac124974b71a165a96ab897f230b6e41c69ba7dacac7. Those artifacts/receipt remain preserved. Current work is SAME design task attempt 1, not accepted implementation.

D1 decision: explicit shared-only listener plus reserved non-default tenant/private service capability guards, including legacy profiles/MCP/provisioning/reaper/retention. Credential audience alone was insufficient because omitting bearer reaches legacy local auth. Ordinary PR9 local tenant behavior stays intact; actual shared+legacy listener/no-token/private-read regression tests are required.

D2 decision: contribute scoped planner role, retain planning request in existing logical coordinator mailbox, atomically claim run control with planningAttempt/token, and execute configured non-BB CLI/MCP supervisor/provider before plan/ack. This replaces the insufficient manually submitted plan demonstrator and permits late planner registration without losing the planning message. No BB spawn or disconnected scheduler.

D3 decision: dedicated per-process lease_renew, current token/leaseRevision/renewSequence/progress budget, separate host heartbeat, explicit returned expiry, immutable continuous budget and atomic CAS against recovery/re-registration. Session liveness cannot renew a dead child. Alternatives of renewing all jobs on heartbeat or reviving expired leases are rejected. Trust is bounded supervisor attestation, not proof of code correctness.

D4 decision: essential explicit recovery and renewal are S2/P1, before S5. P1 advertises/tests 15 pairs; P2 adds three graph-change pairs and webhook/automatic reconnect. Version remains proposed 1.0 before first acceptance; new exact hashes require independent review. No original final acceptance requirement is dropped.

D2 supplemental operator trace checks found two further missing links and were incorporated before freeze: scope-only fresh workers/reviewers now poll distinct retained work_available/review_available invitations with no preexisting assignment, and claims bind their message/current attempt/source. PlanningAssignment now returns trusted DesignAuthorization resolved from AcceptedDesignEntry, making every PlanInput field reachable; config is only a selector and provider proposal only tasks. A34 forbids harness-injected IDs/digest, direct service claims or cached/issue self-acceptance. Existing bus and current authority are still the sole coordination truth.
