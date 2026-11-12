# Contracts: 015

All operations use existing caller/tenant authorization and structured errors. Registry and runs resolve identity from the canonical Git common directory (falling back to canonical checkout for non-Git paths), without filtering by `bbProject`; no cross-tenant or cross-repository results. Reject invalid input without mutation. HTTP is authoritative and MCP, where exposed, delegates to the same service.

- Start-run input gains optional `territory: string[]`; omitted is `[]`.
- `PUT /crew/runs/:id/territory` body `{territory: string[]}` updates once after planning by that run's coordinator member. Initial declaration is separate. A successful no-op or empty update consumes the allowance; retries after success conflict. Unauthorized members, invalid state/input, cross-tenant/run or a second update are rejected. Persist the consumed marker atomically with the update.
- `GET /crew/projects/registry?repoPath=...` returns active runs `{id,title,state,territory,coordinatorMemberId}` in the caller's tenant and canonical project. Existing terminal states are excluded.
- `GET /crew/runs/:id/overlaps` returns active same-project, same-tenant peers with their overlapping normalized entry pairs. An empty territory produces an empty list.

Input normalization and rejection rules are normative in plan.md. When a declaration/update changes a pair from non-overlapping to overlapping, record exactly one activity on each run with peer and matching entries, in the same atomic operation. A pre-existing overlap does not generate another event merely because entries change. No message or enforcement follows.

Assumption: linked Git worktrees of one repository are peers regardless of `bbProject`. Different repositories and tenants remain isolated. Exercise this with a real temporary Git repository and linked worktree, while retaining each checkout for file work.
