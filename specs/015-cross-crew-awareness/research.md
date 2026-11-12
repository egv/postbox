# Research: 015

- **Decision:** use tenant and canonical Git common directory for identity, without filtering on `bbProject`, which is spawning metadata; fall back to canonical checkout path for non-Git directories. **Rationale:** linked worktrees share a repository but have different checkout realpaths. **Alternative:** raw or canonical checkout paths split linked worktrees.
- **Decision:** lexical, segment-boundary prefix normalization as specified in plan.md. **Rationale:** deterministic even for nonexistent intended files and independent of the filesystem. **Alternative:** glob matching or filesystem realpath changes semantics and is out of scope.
- **Decision:** persist a distinct coordinator-update-consumed flag. **Rationale:** empty or unchanged updates still count; territory alone cannot represent that fact. **Alternative:** infer from activity is fragile on old data.
- **Decision:** compare pair overlap before and after each mutation, atomically emitting two activity entries only for a newly overlapping pair. **Rationale:** avoids repeat alerts and handles concurrent declarations. **Alternative:** event per matched prefix duplicates notifications.

Assumption: linked Git worktrees of one repository are peers regardless of `bbProject`. Different repositories and tenants remain isolated. Exercise this with a real temporary Git repository and linked worktree, while retaining each checkout for file work.
