# Ordinary Advisor/Council quickstart

The user's ordinary-agent decision supersedes the original enforced-read-only
admission rule. [Execution contract](ordinary-agents.md) and
[schemas](ordinary-schemas.ts) are authoritative for this extension over314a1bd.
P1 committed preparation receipts remain immutable.

1. Configure separate profiles under `.postbox/crew.yaml` consultations.advisors
   with exact provider/model/reasoningLevel, and advisor or council profile keys.
   Named requests win. Unknown upstream identity is reported. Missing profiles
   may use actual BB project defaults; unavailable named profiles are never
   silently replaced. Set plugin consultationHostId to the SDK host whose
   filesystem hosts the embedded engine, not the caller's host by assumption.
2. Prepare a self-contained question with key, repoPath, mode, scope, options,
   ruleOuts and exact source refs `{path,identity,line?}`; optional skills are
   explicit reference paths. Source identities are caller attestations. Native
   postbox_consultation_prepare returns a durable ID. Repeating the key returns
   current state before config/cap checks. No crew need exist or be paused.
3. Native postbox_consultation_start `{id,key?,maxPasses?}` binds actual calling
   project/environment. HTTP/MCP/CLI must supply projectId/environmentId. Same
   configured host/project/canonical repo is required. A central engine cannot
   use this adapter to prepare remote files. Blank host binding, absent adapter
   and no-spawn mode return501 before dispatch. Native external start refuses
   locally; authenticated HTTP can supply an external executor destination.
4. Call progress `{id}` for one finite observation. Advisors are fresh normal
   BB threads with normal permissions; analysis-only/no-peer-contact prompts are
   not enforced isolation. Collected replies must use the exact per-pass token
   and schema. Actual host-reported settings are distinct from served-model proof.
5. If converged, finish with `{id,key,expectedRevision,synthesis}`. Otherwise
   challenge with `{id,key,expectedRevision,claims,reason,sources}`: <=5 curated
   anonymized materially disputed claims, no peer essays. Same advisors reply;
   default2/hard3 passes. Coordinator owns synthesis/remaining human decisions;
   advice grants no acceptance/SHIP/retry/graph/publication authority.
6. Stop with `{id,key,expectedRevision,reason}` before cancelling a running
   preparation. Unknown dispatch is never resent or declared stopped from an idle
   snapshot. It retains capacity across restart. Reconcile records a candidate
   assertion without granting read/control. Disposal detaches threads; no automatic
   archive/delete/source cleanup occurs.

CLI: `bb postbox consultation <operation> '<JSON object>' --actor <local-actor>`.
Forwarded CLI thread context does not replace actor. Native shared bearer is
refused; MCP consultations are local-mode only; multi mode uses authenticated HTTP.
Private fakeSDK tests do not claim live provider acceptance or030 question wiring.
