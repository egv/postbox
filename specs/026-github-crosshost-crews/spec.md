# Feature Specification: GitHub multi-user cross-host crews

**Feature Branch**: `feat/026-github-crosshost-crews`

**Created**: 2026-11-13

**Status**: Proposed design; attempt 1 revision after independent NEEDS_WORK; current-attempt SHIP required before implementation.

**Input**: Owner-authorized 026 brief, frozen PR9 `176c440706f7addf56ac006cb841b4364c1b01cc`, and `AGENTS.md`.

## User Scenarios & Testing

### User Story 1 - Complete a shared crew from an opted-in issue (Priority: P1)

As a repository operator, I can admit an eligible parent issue and have a planner use agents contributed by two users on two hosts to implement, independently review and integrate its work. Contributors may use native runners without BB. GitHub shows the parent, substantial child issues, dependencies and one dashboard comment.

**Why this priority**: The smallest useful product must execute shared work; a protocol scaffold or local-only crew is insufficient.

**Independent Test**: Fake GitHub, two synthetic users/pools/hosts, disposable storage, actual HTTP and MCP transports: start two supervisors from scope-only configuration, admit one parent twice, discover planner/work/review invitations through the bus and generate two substantial tasks plus integration through the actual configured fake planner; execute across both pools, independently review each current attempt and finish integration. Inspect persisted bus deliveries and dashboard after SQLite reopen.

**Acceptance Scenarios**:

1. **Given** repository opt-in and pool grants, **When** two watchers admit the same eligible parent concurrently, **Then** one stable run and dashboard result; a tagged foreign issue is refused.
2. **Given** a reviewed plan and contributors, **When** selection and polling occur, **Then** role, capability, workspace and capacity determine eligibility; one claimant receives an authoritative assignment.
3. **Given** user A's completed task and source/check evidence, **When** user B independently accepts the same attempt/source, **Then** its dependent becomes claimable. Completion and GitHub closure alone never release it.
4. **Given** substantial units and small internal steps, **When** the plan is projected, **Then** substantial units use native sub-issues (including an eligible existing issue) and native blocked-by edges; small steps remain checklists, implementation/review/retries share the same child's history.
5. **Given** all children accepted, **When** independent integration acceptance succeeds, **Then** the parent completes; the dashboard shows actual user/pool/host/member role+number, activity, PR/evidence, update time and blockers.
6. **Given** no eligible planner at admission, **When** a designated planner joins later, **Then** the retained planning mailbox request drives its configured CLI/MCP provider and authoritative plan/ack; dashboard shows actual planner identity only after claim.
7. **Given** CLI and MCP runners, **When** they use the protocol, **Then** transport parity, actual actor identity and bus acknowledgements hold without BB or another user's credentials.

### User Story 2 - Recover GitHub synchronization safely (Priority: P2)

As an operator, I can recover duplicate, forged, delayed or reordered deliveries and uncertain GitHub responses without duplicate children, lost accepted work or overwritten human decisions.

**Why this priority**: Adds automatic webhook/catch-up reconciliation to P1's authenticated watcher and explicit reconciliation. P1 already requires durable uniqueness, safe outbox and unknown-write handling.

**Independent Test**: Seed an accepted P1 run; drive signed deliveries and a local fake GitHub HTTP server through restart, response loss, leader race, rate limiting and human edits without provider execution.

**Acceptance Scenarios**:

1. **Given** a signed event, **When** it repeats or is reordered, **Then** integration/delivery dedupe and authoritative current-state reads prevent rollback; bad signatures have zero coordination effects.
2. **Given** a lost create response, **When** readback finds a stable marker, **Then** repository/creator verification permits adoption; ambiguous absence stays visibly uncertain instead of causing another create.
3. **Given** human close/reopen/title/body/dependency edits, **When** reconciliation occurs, **Then** scope/field ownership rules apply; accepted attempts remain accepted and independent work continues.

### User Story 3 - Reconnect or replace an offline contributor (Priority: P2)

As a contributor, I can reconnect after reboot, preserve evidence and resume valid work or learn it was fenced. Recovery does not assume a timeout stopped the old process.

**Why this priority**: Adds reconnect/recovery automation atop P1's mandatory stale-token rejection and explicit safe recovery.

**Independent Test**: Seed an accepted sibling and active assignment, disconnect/re-register a fake host, race old results with recovery, and verify stable task identity/evidence and fresh authorization in both stores.

**Acceptance Scenarios**:

1. **Given** an expired lease, **When** the host is offline, **Then** its assignment becomes suspect, capacity remains held and workspace quarantined until verified stop or isolated replacement; independent work remains available.
2. **Given** verified cessation or a distinct granted isolated workspace, **When** authorized recovery occurs, **Then** generation/attempt advance atomically; old completion, review, acknowledgement and replay cannot affect replacement work.
3. **Given** an in-scope missing prerequisite, **When** the task releases its claim and reports it, **Then** an additive revision-checked patch preserves accepted work; owner/authority decisions wait visibly while independent work continues.

### Edge Cases

Wrong installation, repository transfer, removed opt-in, grant revocation during replay, ungranted capabilities, concurrent claims/capacity slots, self-review from another host, historical SHIP, unsupported native relationships, deleted dashboard, partial pagination, skewed clocks, path traversal/symlink escape and hostile issue/output text must fail visibly and safely.

## Requirements

### Functional Requirements

- **FR-001**: Admit only parents authorized by a configured installation/repository scope and eligibility policy; verify repository identity. Labels never establish repository authority. One parent maps to one stable run across watchers/restarts.
- **FR-002**: Preserve authenticated user/pool/host/agent/session/role on every operation, event and replay. Enforce role/collaboration boundaries and current revocation before stored results. Shared-only listeners plus reserved non-default tenancy/service guards also protect shared records against no-token legacy HTTP/MCP actor spoofing; legitimate legacy behavior remains.
- **FR-003**: Contributions explicitly grant repository/workspace, role, capability and concurrency limits. Contributed planner sessions have explicit scoped authority and consume capacity. Match currently available agents and atomically enforce pool/host/run capacity. BB is optional; CLI and MCP clients use the same protocol.
- **FR-004**: Extend existing Postbox bus and durable crew/task/attempt/review state. Claims, revisions, messages and acknowledgements use transactional coordination; no disconnected execution scheduler. Admission must durably reach a runnable non-BB planner through a planning mailbox, authoritative control claim, provider invocation, plan submission and acknowledgement without fictional task IDs. Fresh worker/reviewer clients likewise learn run/task identity from distinct minimally disclosed bus invitations before an authoritative claim; configuration selects accepted design, while the planning response supplies trusted receipt/digest metadata.
- **FR-005**: Create/attach one native sub-issue per substantial independently reviewable task and native blocked-by relationships; small steps remain checklists. Preserve stable mappings, child review/retry history and accepted work.
- **FR-006**: Grant one current assignment atomically with an unguessable token bound to user/pool/host/session/member/task/attempt/workspace and expiry. Reject stale generations/attempts/tokens and mismatched callers before mutation, including replay. Renew each assignment explicitly under its token/process/lease revision; host heartbeat refreshes presence only.
- **FR-007**: Completion fixes source/evidence digests and required checks and becomes awaiting review. Only an independent reviewer of the current attempt/source and passing checks can SHIP/release dependents. Parent requires independent integration acceptance; closure/historical SHIP is insufficient.
- **FR-008**: Retain stable IDs and idempotent envelopes across restart. Valid exact retries return original results; changed payload reuse conflicts. Unknown external writes require reconciliation, never blind duplicate issue/comment/PR creation.
- **FR-009**: Update one readable parent dashboard with states, actual user/pool/host/member role+number, activity, PR/evidence, time and blockers. Coalesce unchanged updates and distinguish awaiting review from accepted; no comment per turn.
- **FR-010**: Verify raw-body webhook signatures before effects, durably deduplicate and reject forged/cross-installation events. Reconcile authoritative current state for reordered events and catch-up; serialize projections with fenced leader/outbox leases.
- **FR-011**: Detect disconnect/reboot/re-registration, fence old assignments and preserve code/evidence. Timeout is not termination proof. Reassign only after verified cessation or distinct granted isolated workspace; old attempts cannot complete/review/overwrite acceptance. Essential explicit recovery and per-job renewal are P1; reconnect automation is P2.
- **FR-012**: Apply audited additive in-scope prerequisite amendments with revision checks. Preserve accepted tasks/source; reject cycles, missing/cross-run references and modification of claimed/accepted work. Owner/product/authority decisions wait without stopping independent work.
- **FR-013**: Enforce human-edit ownership: scope edits become requests; close/reopen never grants acceptance; revoked opt-in stops new execution; dependency/dashboard ownership conflicts need a decision. Never silently expand scope or reopen accepted work.
- **FR-014**: Treat event/body/output/evidence as untrusted. Share only granted task context and explicit artifacts, never another user's credentials/private prompts/files. Enforce workspace roots and argument-vector execution.
- **FR-015**: Provide versioned equivalent HTTP/MCP operations, structured errors and correlation/audit IDs. Test actual transports and real adapter logic with local fake GitHub/provider servers, including non-BB planner/worker/reviewer clients. Phase availability must be explicit: P1 checks all 15 P1 operation pairs, final P2 checks all 18 pairs plus webhook.
- **FR-016**: Require causal RED/GREEN contract/auth/store/bus/GitHub/runner tests, Memory/disposable SQLite where applicable, retained exact-source evidence, independent child reviews and sequential full gates; preserve PR9 behavior.
- **FR-017**: Block implementation until independent current-attempt SHIP of exact design hashes; re-review design changes and honestly record missing tool proof. Synthetic offline evidence does not satisfy real-agent send/receive/ack or real-host/provider/GitHub release gates.

### Key Entities

- **Scope**: Collaboration tenant, installation/repository policy, operators and planners.
- **Pool grant**: Contributor, repository/workspace capability boundary and capacity.
- **Host session/member**: Bound user/pool/host/agent identity, generation, roles, capabilities, heartbeat and stable display number.
- **Run/task/attempt/review**: Existing identities extended with assignment fencing and immutable source/check evidence.
- **GitHub mapping/inbox/outbox**: Verified remote identity, projection key, delivery dedupe and external-write history.
- **Change/audit/receipt**: Scope decisions, additive graph revisions, exact design acceptance and evidence.

## Success Criteria

- **SC-001**: Complete a three-task crew across two pools/two hosts with independent review/integration and no BB worker dependency.
- **SC-002**: Every unauthorized, stale or conflicting case leaves coordination/acceptance/projections unchanged; simultaneous claims yield at most one assignment.
- **SC-003**: Repeated admissions/events/requests and recoverable response loss produce one run, one mapping per task and one parent dashboard; uncertainty is visible.
- **SC-004**: After restart, reconstruct contributor, attempts, source, checks, evidence, acceptance and blockers. Scope amendments never repeat accepted siblings.
- **SC-005**: Every requirement has a named acceptance case and owned slice; offline evidence and remaining live gates are reported separately.

## Assumptions and scope

P1 includes essential durable uniqueness/outbox, authorization, autonomous scope-only discovery/planning, per-job renewal, explicit recovery and fencing. P2 adds automatic webhook catch-up/leadership and reconnect automation. One coordinator/store is authoritative; hosts are runners, not disconnected writers. Development uses disposable synthetic users/issues/hosts/providers/credentials. Default is a scoped GitHub App; real setup/execution requires later release authorization. Excluded: issue7, 025 storage rewrite, PR10/PR11, live migration/cleanup/deployment and UI redesign. Routine choices need no owner reconfirmation. Protocol support does not imply every native provider executable is validated.

## 026-A2: Complete the automatic new-parent trigger in S6

This clarification closes the original eligible-issue -> watcher -> new crew workflow. S5 remains accepted only for its tested authenticated explicit-admission P1 scope. P2 S6 must supply a runnable watcher inside the existing coordinator; an unspecified external caller and tests that call admit first do not deliver the automatic trigger. No new public operation, selector, role or grant is introduced. FR-001/003/010/014 and existing admission/uniqueness/planning-mailbox rules remain authoritative.

An optional owner-provisioned private server `automationCredentialFile` explicitly delegates an existing bearer to automation. It authenticates as its real registry subject through the same normal authentication/authorization as API callers. Current watch or operator permission authorizes discovery/admission; current reconcile or operator permission authorizes projection. Neither implies the other; plan-only and reconcile-only subjects cannot admit. The existing enabled scope, installation/repository ceiling and exact eligibleLabel are required. HMAC/event labels, assignments and registry order confer no actor authority.

With this file absent, there is no delegated automatic discovery, admission or projection; P1 manual APIs keep working. Verified webhook hints may remain queued until authority is configured. With the file present, catch-up runs independently of whether webhook signing is configured, and eligible issue hints can expedite discovery when signatures are configured. Do not choose a different registry subject on failure.

A zero-run production startup must observe a newly eligible fake GitHub parent and create exactly one ordinary run, parent mapping, coordinator mailbox and retained planning_request without a harness admission call. The existing scope-only supervisors then discover/control/execute/review the run. Missed events, restart, duplicate events and competing instances converge to the same run and preserve all accepted work. Public version1.0 shapes,17 FRs,18 pairs/55 definitions and A01-A34 remain; A35-A42 below add explicit automatic-trigger acceptance.

## 026-A3: Exact change-request context in the existing control bus

S7-R1 demonstrated that two requests for different tasks may have the same human reason. A planner must independently act on each retained exact changeRequestId; summary/reason equality is not a request identity or authority source. This corrects the already required autonomous change flow (FR-004/008/012/015, A20/A21), within the existing S7 task. No new public operation, role, grant, private configuration, FR or acceptance-case ID is introduced.

For ControlBusEnvelope.kind=change_request, require both the existing changeRequestId and a new blocker property referencing the EXISTING Blocker definition. The server resolves that exact current authorized request and returns its classification/reason/affectedTaskIds/evidenceDigest together, under the same current coordinator/planningAttempt and delivery rules. Planning_request and coordinator_fenced notices do not carry blocker. The human summary stays display text, may repeat and is never parsed to select affected tasks. Existing caller/design/source/revision checks remain authoritative at amendment commit.

Inbox limit remains an upper count bound. Serialize no more than512KiB UTF-8 of the complete InboxView body per response, below existing1MiB HTTP/MCP bridge/runner bounds. Return whole notices only, retain unreturned notices pending for later bounded polls, never acknowledge or truncate them implicitly. A maximum server-generated notice with canonical timestamp fits; valid maximum contexts and pagination must make progress. An unexpected individually oversized notice is a visible typed failure with no implicit acknowledgment, never a successful empty-page loop. Earlier public-unchanged statements describe A1/A2 history; this reviewed unshipped protocol1.0 candidate amendment deliberately changes only this conditional control payload.
