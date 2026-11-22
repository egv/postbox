# Additive v1 follow-through contracts

Normal crew start and from-thread start gain optional `supervision` enum
auto|required|off (default auto). Host-private proof is only in redacted
`x-postbox-supervisor-proof` auth header or trusted MCP AuthContext. No model
schema takes proof/thread identity. Run stores only verified origin projection.
Native proof comes from actual PluginAgentToolContext. Pinned CLI context is
unattested: --supervision required fails before writes; auto explicitly launches
unbound; off launches ordinary. Supplied invalid/expired proof fails in auto too.

All supervisor operations require normal Caller and fresh private origin proof and
reject members/unbound/foreign origins. Names and body semantics are identical
over REST/MCP; native operator tools obtain proof privately from ctx.threadId.

| HTTP POST | MCP | Native operator tool |
|---|---|---|
| `/v1/crew/supervision/query` | `postbox_crew_supervision` | `postbox_supervision` |
| `/v1/crew/supervision/resolve` | `postbox_crew_resolve_followup` | `postbox_resolve_followup` |
| `/v1/crew/supervision/handoffs` | `postbox_crew_link_handoff` | `postbox_link_handoff` |
| `/v1/crew/supervision/advance` | `postbox_crew_advance_handoff` | `postbox_advance_handoff` |

Query: optional bounded cursor/limit (1–100); returns origin-owned
followups and handoffs with explicit versions/stages and continuation cursor.
No cross-origin data or proofs appear in responses.

Resolve: key, runId, eventId, expectedVersion, disposition
(handled|not_required|escalated), reason and evidence[] (nonblank). Active linked
handoffs veto every disposition. Results are detached saved snapshots.

Link: key, expectedProducerRevision, expectedConsumerRevision,
sourceEventId, expectedSourceEventVersion,
producer {runId,taskId,attempt,reviewId}, consumer {runId,taskId,attempt},
artifact {repository,producerWorkspace,consumerWorkspace,baseCommit,
patchDigest,reviewEvidence[]}. Commit is 40 hex; digest is SHA256; opaque workspace
identity/evidence strings are bounded nonblank attestations, never server paths
to execute. Result includes stable id/version/stage=open. The consumer run owns
the durable link; identical keys bind exact source and target.

Advance: key, consumerRunId, handoffId, expectedVersion, action
(published|verified|continued|escalated|cancelled), reason, evidence[].
Published additionally requires publishedCommit and patchDigest. Verified
requires exact publicationReceiptId, publishedCommit, matching patchDigest,
consumerWorkspace equal to link, checked consumerCommit, passing checks
[{name,passed:true,evidence}] and nonblank guidance. These are operator
attestations. Continued requires expectedConsumerRevision, dependencies all
SHIP/result ready, and uses saved verification/guidance. Auto-resume refuses
manual pause, other parked siblings, pending owner decisions or unfinished
blocking handoff. Retry/resume/receipt commit together; replay repeats none of
their post-commit effects. Escalated/cancelled do not require current source
SHIP and never unpark work: escalated retains needs_owner duty/gate; cancelled
explicitly removes only this gate. Later operator retry is a separate action.
Escalated is gate-active and may explicitly transition only to cancelled under
the same originating authority/current version/reason/evidence. Continued and
cancelled are final; linked-duty dispositions stay vetoed until either. A new
link after cancellation must independently satisfy all current admission guards.
400 INVALID_BODY; 403 FORBIDDEN; 404 NOT_FOUND; 409 CONFLICT. No raw 500/prose.

Bus notice: type=crew_supervisor_followup, runId, taskId, attempt, eventId; full
authoritative duty in query. One message per duty/origin, normal bus fetch/ack.
Proof is never in messages, URL, logs, results or idempotency payloads. Bus is
actor-scoped with IDs only. SDK wake is repeatable at-least-once, not deduplicated
or verified delivery. Durable notices are deduplicated.

Implementation adds machine-readable OpenAPI/MCP schemas matching this contract
before handlers. Unsupported automatic origin returns a typed error on explicit
request; automatic fallback launches report supervision=unbound with a reason.
