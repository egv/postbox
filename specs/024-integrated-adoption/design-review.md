# Independent design acceptance

Reviewer: @thread:thr_pg6t7fgbu6 (existing Codex development thread, read-only).
The initial design was NEEDS_WORK. Corrected design received SHIP before production
integration. The preference addendum separately received NEEDS_WORK and then SHIP
before implementation of that seam. No crew verdict or runtime adoption is implied.

Accepted SHA256:
- spec.md: 8f3b157747f81d9c74362994a658b5be9033be20cc64fdd62e35ba9acf5d1582
- plan.md: 7c5a6235babb654e662b64166ba429d955267d9410536804532e4e0a69a79fa4
- tasks.md (before progress checkbox edits): a55c76b6e61ca202e0a88cc3e5432c8fb16b64a8a547c657c807851f2babb533
- lifecycle-contract.md: eb7321c9187f8a7c9f312264fc144a3404a3eb5d89df7b87fea6786b91e97f1d

Reviewer acceptance statement (main design):
> Independent re-review: SHIP for the corrected offline integration design at the exact hashes below. This authorizes proceeding within the already specified offline implementation scope; it is not a finding that implementation, tests, host lifecycle, constitutional real-agent validation, deployment, or adoption have passed.

Reviewer acceptance statement (preference addendum):
> C6 corrected addendum: SHIP for the offline design at SHA-256 eb7321c9187f8a7c9f312264fc144a3404a3eb5d89df7b87fea6786b91e97f1d. It addresses the settings initialization race within the stated observed-event boundary and explicitly defines fresh reconciliation and epoch invalidation across disable/re-enable. Disposal during initialization and the separate later legacy-helper settlement gate are preserved.

The reviewer required actual SDK lifecycle proof, replay lookup before stale CAS,
thenable continuation confinement, exact-revision final review, and no fabricated
live acceptance. These remain implementation gates; component evidence alone
never established them. The full review messages remain in the referenced thread
and the requesting thread timeline.

Additional accepted layout designs, before their implementations:

- panel-layout.md: bd9821eb57234f8407a670936ed1b5edbf145466bb4804148920a687b8fa7f1f
- detail-mode.md: 0f02843d4a48e74a919a31c2c810fe75e80e9846fcbd0286a32bcd223af48
- security-corrections.md: 731574594aafc186ec6c975f000047a91ef3d35724a448da9c2bac4990179607

The first implementation at 2fea697 received NEEDS_WORK for retry authority,
MemoryStore alias escape and shared-bearer member identity. The corrections
design was independently accepted before implementation; a new frozen revision
requires a separate implementation verdict.

The exact accepted bytes are retained under the private evidence directory's
accepted-design/ folder. Later formatting/progress edits do not replace those
approval pins. Browser findings and full clipping-aware GREEN checks are separate
implementation evidence. The earlier viewport-only visual measure was rejected
and its original captures retained as RED.
