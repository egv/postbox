# Integrated additive contracts

The inherited 015/018/019/021/022/023 contracts continue to apply. HTTP operations
remain authoritative; MCP and supported native tools forward the same
attempt/envelope values. Authenticated HTTP/MCP calls use their verified
credential actor. Local native member tools resolve the calling thread's member;
native member tools fail closed before any network access when an external
bearer is configured, since one credential cannot represent every member.
Configured-credential panel/start actions retain that credential's actor, which
is not necessarily an operator; service-side role checks remain authoritative.

- Outcome and review bodies accept optional `expectedAttempt` (nonnegative safe
  integer). Supplied mismatch returns structured CONFLICT/HTTP409 without writes.
  The check and authoritative task/member/claim/state reads share the existing
  synchronous atomic boundary. Unversioned v1 calls retain legacy semantics;
  their delayed-message provenance cannot be inferred. New role/tool guidance
  tells workers/reviewers to send the attempt they actually inspected.
- Retry accepts optional paired `key` and `expectedRevision`. Incomplete/invalid
  pairs return INVALID_BODY/400. A same-key identical committed payload replays
  the saved task result after operator authorization and before revision/state
  rejection; a changed payload or a
  fresh stale revision conflicts without writes. Legacy calls without the pair
  retain 018 eligibility. An unresolved structured coordination request on the
  task conflicts rather than bypassing its owner/planner decision path.
- The native main RPC exposes the union: retry, organization preview/cleanup/
  coverage, requests/decisions and previous reads/config/steering. Every engine
  error retains optional numeric HTTP `status`, including typed cleanup/audit
  envelopes. Unknown-response retries reuse the entire original envelope.
- Main settings add `organizeCrewThreads` (default true), separate from existing
  `hideCrewThreads`. The later handoff carries legacy helper `enabled` to this
  setting before activation. Settings subscription, epoch and shutdown behavior
  follow lifecycle-contract.md. No preference mutation occurs in preparation.
- The reusable controller's dispose returns an idempotent Promise that drains
  begun work, rejects queued/new explicit operations and permanently invalidates
  automatic epochs. The main owns organizer and engine through one lifecycle;
  actual SDK hook ordering must be exercised, not assumed.

Current-attempt accepted review remains the sole SHIP prerequisite. Retry retains
IDs, attempts and review history, and contributes guidance plus latest prior
non-SHIP feedback to a claim without changing the persisted description.
