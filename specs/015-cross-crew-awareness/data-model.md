# Data model: 015

- **Run:** optional `territory: string[]`, default `[]` for old rows, plus persisted `territoryUpdated` boolean default false. Tenant and canonical Git common-directory identity identify registry scope; `bbProject` remains spawning metadata and does not filter registry scope. Keep `workingContext.repoPath` as the checkout, not the shared identity. Initial declaration does not consume the one coordinator update. Successful update consumes it even for `[]` or unchanged input.
- **Territory entry:** nonempty normalized relative prefix; constraints and normalization in plan.md. Duplicates collapse. No globs, escapes or absolute paths. Undeclared lists overlap nothing.
- **Registry view:** `{id, title, state, territory, coordinatorMemberId}` for same tenant and shared repository/project identity, excluding `done`, `stopped`, `failed` (and any equivalent terminal state). Coordinator may be null when absent.
- **Overlap:** other active run plus pairs of normalized matching entries; one pair of runs can match multiple entries. New overlap activity is durable on both runs with peer and matching entries. Removal/readdition may generate another event on the subsequent new transition.
- **Migration:** idempotently add storage with defaults; preserve all existing rows and tolerate repeated opens. MemoryStore has equivalent behavior.

Assumption: linked Git worktrees of one repository are peers regardless of `bbProject`. Different repositories and tenants remain isolated. Exercise this with a real temporary Git repository and linked worktree, while retaining each checkout for file work.
