# Plan and governance

Use only `/private/tmp/postbox-crew-followthrough-029`, based on accepted 028.
All other source, PR9–13 pins and runtime are protected. Independent exact design
review MUST precede production edits. Only OpenAI development/review.

1. Add a focused supervision service, typed schemas and append-only origin,
   event, receipt, handoff and transition records using existing JSON persistence.
   No mutable unversioned authority counters or separate source-of-truth database.
   Bounded mutable maintenance cursor metadata is operational only.
2. Add private embedded origin authority with signed expiring proofs bound to
   tenant+operator+thread/project. Pin SDK0.6.132 PluginAgentToolContext (bundled
   types20678ff): mandatory native threadId/projectId plus signal. CLI context
   (20554ff) is optional forwarded data, not attestation. Issuance uses only native SDK ctx; rejects member
   threads. Engine validates exact Caller, local mode, signature/expiry and
   non-member status before I/O and at final transaction. Only verified origin
   projection is persisted. Embedded interface passes the issuer function to the
   hosting plugin at native execute. Actor is postbox-supervisor:<threadId>.
   REST uses redacted auth header; MCP trusted AuthContext. Neither public RPC
   nor model arguments/results expose proof or issuer. Missing
   verified bridge is unsupported, never a guessed header/thread association.
3. Capture origin atomically before initial planner launch. Native auto/required
   calls the private issuer; off does not. CLI at this pin supports auto-unbound/
   off and typed required refusal before writes; ctx can diagnose, not authorize.
   No caller-controlled supervisor-thread flag. UI/freeform HTTP resolution
   cannot promote a thread ID to origin authority.
4. CrewService invokes synchronous event recording inside review/outcome
   transactions; one idempotent message/delivery is part of that boundary when
   possible, otherwise an owned outbox is retained for bounded maintenance.
   Signal/wake only after commit. Maintenance handles origin runs in all states,
   restart, lost notices/wakes and paging; queries never acknowledge duties.
   Host delivery is SDK threads.send(mode:auto,text input), owned by bb.onDispose
   lifecycle. No SDK send dedupe is promised: deduplicated bus notice plus
   coalesced repeatable wakes. Persist progressing cursor and cycle upper bound,
   <=100 origins/page every60s, advance past failures; new arrivals next cycle.
5. Explicit link and stage operations enforce same-origin/tenant source and
   consumer identities/current revisions, exact SHIP and artifact bindings.
   Git operations belong to the originating Git owner, not the engine. Attested
   source/workspace/check evidence is clearly identified as such. Link names exact
   source duty/version and creates an independent handoff duty. All dispositions
   of linked active duty are vetoed; escalation retains needs_owner, cancellation
   removes only its gate and leaves task parked. Artifact is patchDigest+baseCommit;
   verification binds publication receipt/commit, workspace, checked commit,
   passing check evidence and saved continuation guidance.
   Escalated remains gate-active; explicit originating-operator cancellation is
   its supported exit. Source-duty dispositions remain vetoed until continued
   or cancelled, never merely escalated.
6. Extract the existing synchronous operator retry write into a shared internal
   primitive if needed. Continued handoff uses one outer transaction for guarded
   retry, allowed automatic resume and the exact receipt. Its private permit is
   derived only by verified handoff authority, not a JSON flag. Normal retry/
   graph/review-recovery paths enforce active handoff vetoes. Preserve 028 caps,
   UNKNOWN and current-attempt fences and all unrelated legacy behavior.
   Continue rechecks source review and exact parked/unclaimed attempt, affected
   pending requests, UNKNOWN, dependencies all SHIP/result ready and manual pause
   intent in that same transaction. Auto-resume also refuses other parked
   siblings, owner decisions and unfinished blocking handoffs. Healing/wakes are
   post-commit; exact replay repeats neither.
7. Record an explicit operator pause even when already automatically paused, so
   continuation never treats that owner intent as automatic. Do not infer native
   process settlement or permission from a state/TTL/pause/receipt.
8. Add operator native tools and HTTP/MCP parity. Existing writer/reviewer
   publication prohibitions remain. Skill/prompt instructions explicitly tell
   the originating supervisor to perform already authorized technical Git
   follow-through and verify the consumer, not stop with a known next step.

## Independent stories and deviation tracking

P1 durable origin follow-through is independently useful and testable. P2 adds
explicit handoff gates without replacing 026 cross-host coordination. The
constitution's real-agent test is a separately authorized release gate, not
claimed by fake providers/hosts. No constitutional completion or deployment.

## Validation

Record meaningful causal RED before handlers. Both stores and real HTTP/MCP
seams: trusted native/CLI origin vs forged/missing/expired proof; current role/
origin/tenant before replay; rollback/messages/observer isolation; producer SHIP
while consumer stays parked; owner wake loss/restart; stage/version/artifact
conflicts; operator receipt attestation; continuation once with exact preserved
attempt/reviews/graph/accepted siblings; duplicate/lost response; manual pause,
cancel, pending owner requests and UNKNOWN vetoes. Unsupported external origin
must fail closed and create nothing when explicitly requested.

Use an actual disposable Git producer/consumer worktree fixture: owner commits
the reviewed private diff, transfers the exact commit, and runs a check failing
before application and passing afterward. No real GitHub/provider/BB crew. Full
suite/lint/engine+plugin types/builds/packaged SDK gate sequentially on exact source,
then independent source review, commit/tree and draft PR. Preserve original REDs
and review history. Runtime adoption remains separate.
