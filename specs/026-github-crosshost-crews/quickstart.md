# Offline validation guide — proposed implementation

This is a runbook for the future implementation. Feature handlers/tests do not yet exist at design time; no test below is claimed executed by this document. Author's actual baseline checks are recorded separately in origin artifacts.

## Prerequisites and gate

Work only at `/private/tmp/postbox-github-crews-026`, existing `feat/026-github-crosshost-crews`, frozen PR9 base. Read AGENTS.md/constitution and verify independently accepted current-attempt design receipt plus all manifest hashes before production edits. Do not equate a completed design task or a populated spec with SHIP. Missing installed-tool proof requires supported operator validation and blocks implementation. After D0 acceptance, complete independently accepted H0 fixture isolation before implementation/full-suite runs; see plan.md/tasks.md. D0 npm test is NOT RUN because existing fixture placement violates this launch boundary. Use existing local dependencies; no install/update, copied credentials, live database, real issue/provider/host or runtime change.

Set PATH to `/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH` for every check; record `node --version`. Reserve canonical absolute output paths before builds/test caches and logs before writing. Test roots use `mkdtemp` in OS tmp, resolve outside all repositories/thread-storage/protected roots, and remove only the owned fixture root in finally. Evidence directory is `/Users/egv/.bb/thread-storage/thr_akc86pichj/github-crews-026-20261113`; keep bounded logs there, not fixture DBs/workspaces.

## P1 demonstrator (A29)

1. Start only the in-process harness with a MemoryStore or fresh SQLite OS-temp file and loopback fake GitHub HTTP server. Seed two synthetic credential subjects/pool owners, configured operator/planner/watcher and reviewer permissions, App token source and replay encryption key. No startup against default/live data is permitted.
2. Through authenticated HTTP scope_put, consent to repository ID and pools A/B. Through each pool owner's MCP/HTTP grant_put, contribute explicit worker/reviewer capabilities, opaque repository workspace IDs and capacity. Register host A and host B via protocol; local workspace mapping stays on each fake host. Scope plannerPoolIds explicitly designates pool A, whose credential/grant permits planner. Pool A/host A offers planner+worker/reviewer with capacity 2, pool B/host B worker+reviewer capacity 2, run capacity 3. The planner control slot counts normally.
3. Two watchers concurrently admit same opted-in parent; assert stable single run. Do not submit plan manually: admission emits task-free planning_request into existing coordinator mailbox. The configured non-BB planner supervisor polls it (HTTP or authenticated MCP), claims kind=planning with received invitationMessageId/expectedPlanningAttempt/config receipt selector, obtains registry-resolved DesignAuthorization in the real PlanningAssignment response, invokes an actual executable/local-MCP fake planner, validates PlannerProposal and copies current control token/receipt/digest/registryRevision only from that authenticated response and submits two substantial tasks (B depends on A) plus integration; it acknowledges only after commit. Project native children/blocked-by edges and one dashboard through actual fake GitHub HTTP adapter. Attach one eligible existing issue in a variant.
4. The fresh worker profile on host A, knowing only its private scope config, polls work_available invitations, learns actual run/task/attempt and atomically claims the retained message; it then uses configured CLI adapter to run an executable fake provider inside its granted OS-temp workspace. Host B uses actual MCP runner bridge. Host heartbeats maintain session presence only; each supervised planning/work/review job uses lease_renew and returned deadlines/revision. Drive fake clock through multiple renewals; kill a fake child while host stays alive to prove it cannot renew. Receive and acknowledge existing bus assignment messages via shared wrappers; no ack implies outcome.
5. Report task A canonical SourceManifest/source artifact and check/evidence through HTTP. The granted reviewer verifies actual shared file bytes and required check evidence against the pinned digests. Assert B remains blocked. The fresh reviewer profile on host B discovers review_available with actual run/task/attempt/source through shared inbox, claims that retained invitation, inspects shared explicit artifacts and submits current-source SHIP; then B is released. Exercise cross-pool work handoff and user A's independently discovered review of B. The harness never supplies run/task IDs or makes manual service claims for either supervisor. Integration requires its own execution and independent current-attempt SHIP.
6. Read status and fake GitHub comment. Assert one readable dashboard, stable member numbers, contributors, activity, PR/evidence, awaiting-review vs accepted, timestamps and blockers. Reopen SQLite; assert same IDs/source/reviews/deliveries. Verify neither host needed BB or received the other's credentials/private inputs.

Expected test commands after S5 exists (each run retained as RED before implementation and GREEN after):

```bash
./node_modules/.bin/vitest run tests/contract/shared-026.auth.test.ts
./node_modules/.bin/vitest run tests/integration/shared-026.legacy-boundary.test.ts
./node_modules/.bin/vitest run tests/integration/shared-026.claims.test.ts tests/integration/shared-026.leases.test.ts tests/integration/shared-026.recover-explicit.test.ts
./node_modules/.bin/vitest run tests/integration/shared-026.github.test.ts
./node_modules/.bin/vitest run tests/integration/shared-026.runner.test.ts
./node_modules/.bin/vitest run tests/integration/shared-026.e2e.test.ts tests/contract/shared-026.parity.test.ts
```

Use both store variants, actual HTTP/MCP serialization and fake network/provider seams; direct method/fixture-only acceptance is insufficient.

## P2 recovery and safety

P1 S2/S5 already executes essential explicit recovery/renewal. Run P2 shared-026.reconcile/recovery/changes suites after their slices for automation/additive amendments, not to retroactively complete P1. Inject clock changes rather than sleeping. Cover signed/forged/deduped/reordered webhooks, unknown response, leader/outbox races and durable rate-limit schedule. Mark disconnected host suspect/quarantined; verify stale writes/replay denial. Permit replacement only after verified stop or a distinct granted isolated workspace. Add missing in-scope prerequisite with revision check; retain accepted sibling/source. Confirm human closure/edits cannot override acceptance and independent work continues during decisions.

## Sequential full gates after integration

With local Node24 and exclusive canonical output reservations, run in this exact order, retaining exit/source evidence for each:

1. Repository root: `npm test`.
2. Repository root: `npm run lint`.
3. Repository root: `npm run build`.
4. `bb-plugin-postbox`: `./node_modules/.bin/tsc --noEmit`.
5. Repository root: `npm run build:plugin-engine` (private vendor/engine.mjs).
6. `bb-plugin-postbox`: `bb plugin build` (build only, no install/dev/reload).
7. Repository root: `./node_modules/.bin/tsx bb-plugin-postbox/tests/packaged-integration.mts` (loads actual dist/server.js through installed SDK fake host).

Packaged harness must explicitly use fake execution providers and isolated data; assert zero target thread/provider launches. No UI changes are proposed; if implementation adds UI, add browser inspection of isolated synthetic data before acceptance. A baseline check at design time does not substitute for exact integrated-source gates.

## Evidence and delivery

Per child: run/task/current attempt/member, design/review receipt digest, exact command, exit code, RED assertion, GREEN and relevant regressions, source digests, reviewer identity/decision and boundary labels. Final root receives exact-source independent review and OPEN gate list before preparing commit/draft PR. No member commits/pushes/real issue writes or deployment.

OPEN release gates: real accounts/two hosts/native target providers/scoped GitHub App, constitution real-agent MCP send→receive→ack and separately authorized production provisioning/deployment. Synthetic component/integration success is useful offline evidence only.

## Runnable non-BB configuration and planner lifecycle (proposed P1)

A future shared coordinator starts with `POSTBOX_LISTENER_PROFILE=shared SHARED_CONFIG_FILE=<private-server-config> node --import tsx src/index.ts`. That profile exposes ONLY shared routes, uses dedicated credential/key configuration and disables automatic legacy stdio MCP construction from POSTBOX_TENANT/POSTBOX_ACTOR. Optional legitimate legacy listener is separate and uses reserved-tenant/service guards over the same Store. Harness starts actual ephemeral loopback listeners with in-memory/private tmp config; these commands are documentation only at D0. Instrument the legacy spawner/waker to fail if called: shared admission creates mailbox/run state without calling legacy CrewService.start/BbCliSpawner.

Start contributed supervisor with `node --import tsx src/cli/shared-runner.ts --config <private-runner-config.json>`. Validate strict RunnerConfiguration from the schema catalog. Required fields: coordinatorUrl, owner-only credentialFile, scopeId/hostId/agentId, maxConcurrent, workspaces (opaque ID→private canonical root/repository/isolation), profiles (role/provider/cli-or-mcp/executable/fixed args/environment key allowlist; MCP adds fixed toolName) and artifactOrigins. Planner profile also requires acceptedDesignReceiptId; the planning claim resolves the selector in the trusted registry and returns exact scope/run-bound DesignAuthorization (receipt/digest/current design attempt/registryRevision), which supplies the required PlanInput values. Config is not proof and provider output cannot supply acceptance. bootId/processInstanceId are generated locally for this boot/job, not copied from other users. No generic POSTBOX_ACTOR authentication or BB installation is required.

For A31 first admit while planner offline, assert awaiting-planner dashboard and retained bus request. Then start configured fake planner supervisor, inspect actual spawn/MCP invocation, control claim, validated proposal, token-fenced plan and ack. Crash after durable plan before ack and replay same deterministic envelope: no duplicate graph/child issues. Observe real planner user/pool/host/role+number. Attempt worker-role plan, loser ack and old planningAttempt after operator recovery; deny without effects. Test missing/revoked/wrong-scope/stale receipt/digest/revision through actual claim/plan/replay, including denial after successful result caching. Keep accepted tasks on coordinator takeover.

P1 conformance is the 15 P1 pairs marked in the catalog, including planning, lease_renew and explicit recover; P2 operations are not advertised or stubbed. After P2, final conformance covers all 18 pairs plus webhook. A30 verifies both real listener profiles and legacy MCP/private reads over one store; A32 verifies >3 lease periods, host-alive/job-dead, no-progress budgets, no-extension replay and renewal-versus-fence CAS. All remain future implementation evidence.

Fresh worker/reviewer bootstrap is part of that same runnable path: each registered profile polls by scope and role, receives minimally disclosed work_available/review_available without any assignment ID, copies run/task/attempt/source into an invitation-bound claim, then uses only the returned authoritative assignment for execution/review and job renewal. Distinct retained mailboxes use existing bus delivery semantics. Duplicate/stale invitations are safe; claim revalidates readiness, source, grants and capacity, and only winner can ack after durable result. A34 starts BOTH composite supervisors from private config/scope and records actual message→claim→provider→result→ack traffic; test code must not inject IDs or accepted-digest values into their state. Every PlanInput field has an explicit reachable source in data-model.md's table.

## 026-A1: configuring capabilities before discovery

A private runner configuration may include `"capabilities": ["typescript"]` alongside scopeId/hostId/agentId. The pool owner must separately grant those capabilities for the scope; local configuration is a request, not authority. Omitted capabilities retain `[]` behavior for existing capability-free configurations. Set only capabilities supported by this logical supervisor and its role profiles. No new CLI flag, environment-derived selector, public grant read, or provider-name convention is required.

The real CLI reads this field from the owner-only configuration before registration. Registration sends that exact validated set through HTTP/MCP, then scope-only discovery uses the authorized session. Unknown task IDs, capability IDs or design digests must not be injected into supervisor state by a harness. A34 must now include nonempty work/review requirements matched by explicit private config and permissioned grants, plus denial for an ungranted advertisement and a capability-free compatibility control. Real target credentials/hosts/providers/GitHub remain separately authorized gates.

## 026-A2 automatic watcher startup (offline fixtures only)

The explicit-admit P1 recipe above remains supported and its accepted evidence stays historical. The complete initial trigger uses a private server configuration with an additional optional field:

```json
{
  "automationCredentialFile": "/absolute/private/automation.token"
}
```

This is an excerpt, not a replacement for required server provisioning. The file contains an existing dedicated shared bearer; provision its registry identity and current scope/repository ceilings normally. For the complete watcher/projector, explicitly grant watch+reconcile, or use an explicitly delegated bounded operator. A plan-only or reconcile-only principal cannot admit. A watch-only principal does not acquire projection permission. Do not put a token literal in JSON/argv/logs; use existing owner-only bounded-file protection and only synthetic credentials here.

Omitting this field preserves manual P1 and disables delegated automatic side effects. Valid signed webhook hints may queue without it but grant no actor authority. With it, initial/periodic catch-up works even without webhookSecretFile; configuring the independent App HMAC file enables signed event hints as well. Runtime token failure/rotation is handled through current normal auth with visible backoff and retained work, never another registry identity.

Launch the actual source coordinator through the existing private SHARED_CONFIG_FILE entrypoint. In the test, begin with zero runs and one freshly eligible fake GitHub parent in the configured repo. Deliver a signed event, or intentionally deliver none for catch-up. Do not call admit in the harness. Observe one native run, parent mapping, coordinator mailbox and retained planning_request. Start the already supported private scope-only CLI/MCP supervisors; they learn run/task identity and trusted design authorization from bus/current server responses and execute/review/integrate normally. Reopen the disposable SQLite/entrypoint and prove stable identity and backlog recovery. Preserve ordinary manual APIs and the15 P1 operation pairs while S7 adds its separate3 pairs later.

Actual target credentials, real GitHub installation/webhook registration, paid/provider/real-agent runs, host isolation, backup/adoption and deployment remain later separately authorized gates. These instructions authorize no real-host runtime action. Follow current design-current-verification-a2.json after exact A2 adoption; keep original D0/A1 proof files and archived sources unchanged.

## 026-A3 planner request context and batching

The same authenticated planner inbox now returns a change_request control notice with exact changeRequestId and blocker together. For example, after ordinary run/control provisioning the application-produced payload includes kind=change_request, planningAttempt, changeRequestId, and blocker={classification:in_scope_prerequisite, reason, affectedTaskIds, evidenceDigest}, alongside the unchanged message/correlation/scope/run/summary/time fields. The snapshot comes from the exact current server request; never synthesize it from human summary text or issue instructions. Two equal reasons must still dispatch their respective requests independently.

Existing planning_request and coordinator_fenced envelopes keep their old shape and omit blocker. A missing/malformed change blocker is invalid and cannot start a provider. Poll limit is an upper count bound; responses may contain fewer notices to fit512KiB serialized UTF-8 body. Acknowledge only actual returned IDs under current coordinator authority and poll again for retained excess; do not infer an empty tail or auto-acceptance from batching.

For offline validation, use private fake GitHub/provider configurations and the actual HTTP/production stdio MCP path to deliver two distinct equal-reason requests, drain bounded maximum-context batches and exercise exact lost-ack continuation on subsequent healthy turns. No real setup/target/provider/host authority is added. Follow NEW design-current-verification-a3.json only after accepted adoption; old A2 proof and all earlier approval bytes remain immutable historical evidence with explicit archives.
