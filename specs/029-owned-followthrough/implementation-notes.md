# Implementation and validation status

The four independently accepted 029 design documents remain byte-identical.
This implementation is stacked on 028 commit
`1a4f2710899e0fe1fd8367f4023e6ef926ae0832`; installed runtime and earlier candidate
pins remain unchanged.

## Start response uncertainty

Crew start retains its existing non-idempotent semantics. Unlike Resolve, Link
and Advance, it has no command key or versioned replay envelope. Two calls with
identical arguments may be separate launch intents. Native tools do not
implicitly retry a missing start response. Full start idempotency or an
origin-wide in-flight launch ban would require a separately reviewed contract.

If a start response is missing, use `postbox_supervision` in the originating
thread and paginate every result to locate the original owned run. Inspect its
status, members and actual native dispatch before continuing. Continue with the
original run when identified; do not automatically resend Start or create a
replacement while its outcome is unresolved. An empty page, a planning state,
or `unknownDispatch=false` does not establish that no planner launched. The
existing UNKNOWN native-dispatch fence remains authoritative. A subsequent
Start is a new launch request, even with identical arguments.

An independent implementation review reproduced duplicate launches when its
probe explicitly invoked Start again after a dropped response. A separate
independent read-only scope assessment confirmed this is a real operational
risk, but start replay is outside the four accepted design documents. The
finding and failed probe remain preserved; they are not relabeled as passing
or claimed to be fixed. This clarification adds no start deduplication or new
SDK identity assumption.

## Current review correction

029 handoff admission now considers a review-cap record only for the currently
parked attempt. A superseded record after an authorized operator retry no longer
blocks an unrelated later handoff. A current unresolved cap still vetoes it.
The existing 028 coordinator checks and per-task recovery allowance are retained.
Both-store HTTP/MCP regressions reproduce the former refusal, preserve the
current-cap veto, and verify task/review history remains intact after linking.

## Acceptance boundary

Private temporary Git fixtures verify a consumer check fails before transfer
and passes at the exact reviewed published commit. Publication, workspace and
check receipts in the product remain operator attestations. Pinned SDK fake-host
checks are offline evidence, not live-host delivery or constitutional real-agent
validation. Source review, exact revision binding and candidate publication are
recorded separately. Deployment and runtime adoption remain open.

## Incomplete creation receipts

Native and CLI starters validate the complete creation receipt before reporting
success. Missing bodies, malformed values and missing identity fields produce
inspection guidance without automatically resending the request. A private
supervised start requires a supervised receipt; it cannot silently downgrade to
unbound. Ordinary external starts can still accept a complete legacy creation
receipt and explicitly report unbound. The server may already have committed
the run when a reply is lost; the caller must inspect the original as above.

Creation receipts also require `201 Created` and the canonical UTC ISO timestamp
emitted by the engine. JavaScript date normalization is insufficient: numeric
strings and impossible calendar dates must not become successful launches. An
unexpected success status follows the same inspection path, without resending.
