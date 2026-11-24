Current user-directed extension over commit314a1bd: ordinary agents with unenforced isolation. [Ordinary execution amendment](ordinary-agents.md) and [exact schemas](ordinary-schemas.ts) supersede the earlier blanket start refusal and enforced-isolation admission requirement. Prior P1 receipts stay valid for their committed scope. Existing release/no-live-mutation boundaries remain.

# Contracts

All operations are POST under `/v1/consultations/`, with corresponding MCP `postbox_consultation_{prepare,get,cancel,start}`. Native tool names match MCP. Successful operations200; auth401/403, absent or other-owner404, invalid400, conflict409, execution unsupported501. Errors follow existing `{code,message,correlationId}` HTTP / `{code,message}` MCP conventions. `CONSULTATION_UNSUPPORTED` is a new typed501 code. Bodies reject unknown fields and receive the same service-level TypeBox validation in every adapter. Max request32KiB UTF8; IDs1–200 nonblank safe URL-independent strings. Caller is existing authenticated tenant+actor. Local actor headers retain existing local-mode trust assumptions; this is not a same-UID security boundary. No raw proofs or tokens persisted.

## prepare

Request: `{key,repoPath,mode:"advisor"|"council",profiles?:string[],count?:integer1..4,question,scope,options:string[],ruleOuts:string[],sources:{path,identity,line?:positiveInteger}[],skills:string[]}`. Strings nonblank max4096 unless IDs max200; scope/question max4096, options/ruleOuts max10, sources max20 (min1), skills max5. Profile requests1..4 unique; Advisor requires count1 and <=1 explicit profile; Council defaults3 and permits1 only as an explicit degraded request with warning. Contradictory explicit count/profiles length invalid. Actual selection can be fewer than requested, including0. `repoPath` is confined through existing ProjectConfigService, not used to read sources. Catalog defaults to unavailable/unknown at this SDK pin. Caller model-lineage facts are private metadata, not a request field.

Response is the full Preparation: `{id,version:1,state:"prepared",createdAt,request,packet,selection,execution:{supported:false,code:"CONSULTATION_UNSUPPORTED",reason}}`. packet is identical problem text for every requested seat. selection contains desiredCount, profiles (configured/requested snapshots), eligible roster entries only from verified available catalog facts, diagnostics, callerFamily (null if unknown). A selected/requested profile snapshot never implies it ran. An empty configured roster still produces a useful packet with explicit diagnostic. Caller-scoped idempotency key plus canonical sorted-key JSON fingerprint; source/config/catalog snapshots stay fixed on replay even if config changes. A fresh key reads current config. No insertion until all validation/config checks succeed.

## get

Request `{id}`. Returns the owning preparation including retained cancellation. No other-owner existence disclosure. No listing endpoint. No mutation, wake, spawn or source verification.

## cancel

Request `{id,key,expectedVersion:positiveInteger,reason:nonblankText}`. Owner lookup precedes replay. Atomically increments version1->2, state cancelled, retains original packet, records cancellation `{key,fingerprint,reason,at}`. Exact cancellation replay returns committed record before version check; changed payload/key reuse conflicts. Already cancelled under a different key conflicts. There is no resumption, retry or deletion. Cancelled records do not count against16 prepared-per-owner admission cap.

## start

Request `{id}`. Owner lookup first. Always throws501 `CONSULTATION_UNSUPPORTED` with pinned SDK missing-enforcement reason. Prepared and cancelled records remain unchanged. No actor/thread registration, launch reservation, subprocess, network provider call, or native SDK spawn/send occurs. This refusal is an intentional supported production behavior, not a transient launch failure to retry.

## Config

`consultations:{advisors:Record<string,{provider,model,reasoningLevel,prompt?:string,label?:string,tags?:string[]}>,advisor?:string,council?:string[]}`. Required provider/model/reasoningLevel explicit. Max16 profiles, tags max20 safe tokens, prompt max4096,label max200. Profile keys safe tokens. Preset refs must exist, council max4 unique. No arbitrary family/availability/capability field accepted. The existing project config HTTP/SDK view must preserve this optional block through read/write without changing roles or worker caps.

## Pure protocol API (no execution)

`validatePass1(value)` returns validated Pass1 or INVALID_BODY.
`buildChallengePacket(pass,claims)` validates pass2..3 and <=5 unique claims with `{claimId,claim,conflictingSources:string[],missingProof:string,highImpactRisk:string}`. Requires at least one conflicting source or nonblank missing proof; no profile/peer/session fields. Produces only the curated claims, pass number and follow-up instruction, no Pass1 essays. Text max4096, sources max20. Missing proof/high-impact risk may be empty strings when inapplicable.
`validateFollowup(value,claims)` requires exact curated claim coverage and bounded strict FR8 shape.
`nextPass({pass,maxPasses?,materialDispute:boolean,reason})` pass1..3, default cap2/hard3, rejects pass>cap; finishes on no dispute or cap, otherwise returns next pass. Nonblank rationale always required; cap+dispute => unresolved owner decision marker, never another pass.
`validateSynthesis(value)` enforces FR9 bounded fields and returns a projection containing `executionVerified:false`. Supplied roster actual fields may be null; it never upgrades attested metadata to verified. No schema allows retry/SHIP/graph/crew operations.

These helpers are a library for a mediator handling untrusted supplied analysis. They do not populate durable advisor pass state, call a model, attest contrast or claim real sessions. P2 adapter contracts and lifecycle in spec FR10–12 require a new design gate before implementation. There is no test-only executor disguised as a production host.

## Normative schema source

`schemas.ts` defines exact field names, additionalProperties:false objects, limits and HTTP/MCP request/output shapes. The service will import this design artifact as the single schema source. All pure helper inputs also have a32KiB serialized UTF8 bound. Selection profiles are desired snapshots, roster is the subset verified available (still not actual execution); unknown profiles remain only in profiles. The current production path always supplies an empty trusted catalog. No catalog/family injection is public. Preparation cap counts state=prepared. Config RPC validation and settings saves must retain the consultation block. Profile prompts/tags/labels remain labeled selection metadata separate from the identical blind problem packet. The blind problem packet includes the default Pass1 contract and explicit no-peer-contact instruction. Optional follow-up contract is a separate bounded helper packet.

## R3 clarifications (normative over earlier shorthand)

- Multi-mode service MCP consultation operations refuse403 FORBIDDEN before all owner reads/replay, irrespective POSTBOX_ACTOR/POSTBOX_TENANT or supplied labels. The shipped stdio transport has no verified revocation-aware credential binding; it cannot use the new private preparation ledger in multi mode. Other existing MCP tools are unchanged. Real stdio-context tests cover forged labels, missing and revoked credentials. HTTP multi mode uses existing live bearer lookup on EVERY call, including replay/get/cancel/start; missing/revoked credentials401 and token identity wins over conflicting actor header. Native shared-bearer mode is refused before forwarding. This is an explicit transport limitation, not multi-user MCP support.
- Prepare replay returns the **current owned record**, e.g.version2/cancelled after an intervening cancellation. It is not a historical version1 receipt. Its state/version identify the result. Public PreparationSchema is a correlated union: prepared requires version1 and has no cancellation; cancelled requires version2 and a cancellation. Replay checks caller, body validation and fingerprint, then precedes config reads and cap admission; invalidated config and full cap cannot prevent owned exact replay. Public cancellation excludes private fingerprints.
- Seat count precedence: explicit profiles -> their length; else mode-specific configured preset -> its length; else count (Advisor default1/Council default3). When count is supplied with explicit/preset keys, it MUST equal their length. Advisor always requires1. Unknown explicitly requested keys400. No named-seat substitution. One-seat Council (explicit count, explicit profiles or configured preset) is allowed with a degraded warning. Explicit/preset order is preserved. Without named seats, sort all configured candidates by: verified available+verified contrasting lineage first; other verified available second; unknown/unavailable last; within each group descending independently sourced integer reasoningRank0..100 (missing rank0), then key Unicode code-point lexical order. Select up to desiredCount and report every unavailable/unknown/missing seat. Same vendor serving different model families does NOT establish independence: verified contrast requires BOTH known different canonical family and vendor relative to the caller. Catalog lineage provenance is private trusted adapter input; no substring or SDK grouping inference. Unknown caller lineage means contrast unknown, including with a verified-available profile: availability is retained, contrast warned. Explicit/preset same-family/vendor selections remain visible with degraded warning. Production catalog and caller lineage are empty/unknown. Configured seats are planning intentions only.
- P1 synthesis input uses `suppliedRoster`; output retains that name, emits `actualRoster:[]`, `executionVerified:false`, `provenance:"caller-supplied-analysis"`. No untrusted provider/model/thread/pass field ever enters actualRoster. Accepted/rejected claimIDs must be unique across BOTH sets; every accepted/rejected claim requires at least1 citation. `nextPass` additionally requires citations `sources` (1–20), and returns exact NextPassResultSchema. At unresolved cap return action finish,nextPass null,ownerDecisionRequired true; convergence returns finish,false; unresolved below cap returns next-pass with pass+1,false. ChallengePacketSchema pins envelope and provenance; redaction is an explicit supervisor assertion, never engine-verified. All helper input/output text is untrusted analysis.
- Token/model grammar now deliberately matches existing safeToken/safeModel with no leading hyphen and max200. Record map-key length is enforced in its REGEX, not only string maxLength. Skills may be omitted and omitted stays omitted in the replay fingerprint; packets normalize missing skills to[]. Rendered packet has a separate64KiB UTF8 maximum after instructions/JSON escaping; larger rendering rejects400 before insertion, even if request <=32KiB. No silent truncation. Profiles/config bounded by existing crew-file byte cap; public preparation JSON bounded256KiB before insert.
- Exact CLI: `bb postbox consultation <prepare|get|cancel|start> '<JSON object>' --actor <local-actor>`. Only those four commands; malformed JSON/unknown args/missing actor fail nonzero structured `{code,message}` on stderr. JSON result on stdout with exit0; prepare result MUST contain id/state/execution. --actor required even with forwarded thread context. When engine token is configured the HTTP credential determines actor and `--actor` is diagnostic only, never overrides token. RepoPath explicitly names the ENGINE host checkout (not the invoking machine path). Native derives owner from trusted ctx.threadId; two native threads cannot read each other's preparation. Native cancellation/start use the same owner identity. These operations confer no crew authority.
- Acceptance must exercise the actual extracted panel config payload builder (used by app.tsx) plus SDK strict RPC and file reread after cap-only edit with full profiles/prompt/tags/presets. Native/CLI tests use actual plugin factory registrations via pinned fakeSDK and real HTTP service, include forwarded context without actor and both cancelled/prepared start refusals. Regression test SOURCE ships in repo; temporary fixture DATA lives outside repo and thread-storage. Every start refusal asserts zero native launch/send, actor/member/crew/source changes. `ErrorSchema` includes new501 code. OpenAPI derives from exact schema artifacts and includes operation request/error/result schemas.

## Settings preservation correction after source review

A preserving save uses a DISTINCT POST /v1/crew/projects/config/preserve
endpoint, with the existing exact ProjectConfigUpsert request schema and
CrewProjectConfig response schema. The ordinary complete-config PUT remains
available for explicit YAML/HTTP profile edits. There is NO new preservation
flag on PUT, no compatibility fallback, and no client read-merge-PUT emulation.
An older external engine returns404 for the new path before any write.
The panel's existing setProjectConfig SDK RPC always uses the new POST path.
A missing/unsupported path is an error to display, never a reason to use PUT.

The submitted config is fully validated without coercion or removal. The
writer reads the latest confined file and retains its consultation subtree,
including its absence, immediately before serialization/write. Submitted
cap/roles fields replace those fields; stale submitted profiles never overwrite
newer ones. The RPC still validates supplied profiles and the actual panel
uses the extracted payload builder. Preservation is synchronous read/merge/write,
not an OS-wide lock or exclusion against another process writing mid-call.
The matching local-mode service MCP tool postbox_config_preserve uses the same
shared service operation, request, response and error contract. Multi-mode
stdio refuses this operation before reads/writes because its owner is unverified.
Authenticated HTTP preserves the existing caller and repo allowlist boundaries.
This is an existing config-control operation with a safer write mode, not a crew
mutation/acceptance/publication grant. Advisors do not exist or receive it.

Config HTTP must validate the raw exact public schema before any mutation, with
no Ajv type coercion or property stripping. Writer serializes final merged YAML,
checks UTF8 against crewFileMaxBytes BEFORE opening/truncating/creating any file,
and leaves existing bytes unchanged on oversize/validation/stale-shape errors.
All consultation string limits use JSON Schema Unicode code points with separate
serialized UTF8 limits. A direct pinned Ajv8.20.0 dependency (already present in
private reviewed dependencies) may validate this exact schema instead of the
TypeBox checker whose UTF16 length semantics disagree. No network install needed.
Consultation body-limit errors map to400 INVALID_BODY as specified, not413.
Native/CLI successful prepare/get/cancel replies must pass the correlated public
PreparationSchema; a successful start reply is always a protocol error. Invalid
or incompatible external replies never report success or claim remote effects.
A valid rank0 retains its independent source provenance.

Acceptance adds causal RED->GREEN cases for raw HTTP unknown/coerced profile
fields preserving exact file bytes, oversize YAML preserving a valid file,
intervening YAML profile changes before cap-only actual panel/RPC save,
schema-valid supplementary Unicode through HTTP/MCP/protocol/config, incompatible
native/CLI success bodies including a bogus successful start, HTTP oversized400,
and sourced rank0. Real execution remains unsupported; no030/runtime integration.

Compatibility acceptance: an actual new plugin factory against a legacy-style
external engine that accepts only GET/PUT config must refuse the panel save with
zero PUT/write calls and unchanged bytes. No automatic PUT fallback. Shared
HTTP/MCP preserve service, raw schema rejection and multi-stdio refusal are tested.
