# 027 claim authority and blank-prompt correction design

Frozen e6b15b8 remains NEEDS_WORK. This addendum clarifies worker admission only;
no claim/operator/config API semantics, reaper policy or installed state changes.

## Match the current claim authority

Keep the run's frozen roster for worker role/config selection and per-run capacity
classification. Before reserving a new worker, require that the exact existing
slotForRoleKey(tenant, roleKey) used by requireMemberRole also resolves to worker.
Perform that read in the SAME admission transaction as demand/cap checks and
actor/member insertion. Current global docs=reviewer therefore vetoes a docs
worker reservation even if the run was frozen with docs=worker. Skip that role
with the existing bounded warning; continue other valid role demand. Preserve
both the frozen run roster and operator's current configuration unchanged.

This does not retroactively change authorization for existing members. A later
operator role edit after reservation may still revoke their existing claim rights;
the patch guarantees compatible authority at the atomic reservation boundary,
not an immutable role grant or permission to undo later operator edits. Unknown
legacy keys follow existing slotForRoleKey fallback semantics but still require
a resolvable usable worker definition before reservation.

## Blank-template compatibility

An empty/whitespace STRING prompt is a supported shorthand for the canonical
built-in worker template shipped in role-presets.ts, captured as a string from
BUILTIN_ROLE_PRESETS (not from the operator-editable global worker row). Build a
detached effective RoleDefinition with that template, preserving custom role key,
provider/model/reasoning/tags. Pass the effective definition into spawnMember.
Do not persist this normalization or overwrite either global or run-frozen config.
A non-string/missing prompt remains invalid and is skipped before any reservation.
No prompt is inferred from issue text or another user's role configuration.

The effective template must interpolate actual run ID, working directory and
project brief via the same buildRoleBrief used by BbCliSpawner, and include claim,
reservation, reporting and heartbeat instructions. Explicit nonblank templates
remain byte-identical; only empty/whitespace templates receive the safe default.

## Verification / governance

Before code, both-store causal RED must show: a custom role changing globally from
worker to reviewer after run start cannot produce an unclaimable worker, and a
blank custom prompt produces meaningful actual rendered instructions rather than
an empty agent brief. Test empty, whitespace, custom/default worker prompts,
unchanged explicit template, preserved frozen/current operator configs, no orphan
actor/member, and valid other-role progress. Repeat the full combined gates, freeze
new source/inventory and obtain exact-revision independent review. No actual agent
is spawned; real-agent/host/adoption gates and reaper-cause uncertainty remain open.
