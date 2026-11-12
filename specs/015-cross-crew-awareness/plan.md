# Implementation Plan: Cross-crew awareness (015 FR-001–005)

## Summary

Add optional persisted territory, a tenant-scoped project registry, pure segment-aware overlap detection, and activity on both runs for newly overlapping pairs. Feature 017 is already present; do not reimplement reservation scoping. No messaging, negotiation, enforcement, GitHub transport, or cross-owner delegation.

## Technical Context

TypeScript strict / Node >=20; existing Fastify, TypeBox, MemoryStore and SQLite. Project identity is tenant plus the canonical Git common directory (resolve `git rev-parse --git-common-dir` against the checkout and realpath it), so linked worktrees of the same repository share identity. Resolve both run and registry queries identically. Do not filter on `bbProject`; it remains spawning metadata. For non-Git paths, fall back to existing canonical repo path. Preserve `workingContext.repoPath` as the actual checkout for spawning, file work and configuration. HTTP is the contract source; preserve existing transport conventions. See contracts/api.md and data-model.md.

Normalize input lexically, without filesystem access: accept nonempty relative slash-separated prefixes, reject absolute paths (including Windows drives/UNC), NUL, backslashes, globs (`*`, `?`, `[` and `]`), and any `..` segment; discard `.` and empty segments, remove trailing slashes, reject an empty resulting path. Preserve case. Deduplicate normalized entries in input order. A segment-boundary comparison (`a === b || a starts with b + '/' || b starts with a + '/'`) prevents `src/auth` matching `src/authors`. Empty list or omitted territory means undeclared.

At start, optional territory is initial declaration, not the coordinator update. After planning, the coordinator member may successfully update territory exactly once per run, including setting an empty list; persist a separate consumed flag, even if the value is unchanged. Reject other callers, a second update, and invalid input without mutation. Use existing coordinator identity and tenant checks. For each successful declaration or update compare unordered run pairs before/after; write one activity event to each run only when that pair transitions from no overlap to overlap. Changed entries on an already overlapping pair cause no new event. Serialize the update, overlap comparison, and paired events atomically to avoid duplicates under concurrent declarations.

## Constitution Check

Contract-first and dual transport; tenant-scoped operations; tests must be observed RED before code; integration tests cover HTTP/store and MCP/service seams; activity gives an audit trail. No lifecycle, bus, reservation, or worker-cap changes. SQLite upgrade is additive and idempotent; old rows retain defaults. Complexity tracking: no deviations.

## Structure and Verification

`src/domain/types.ts`, `src/contracts/crew.ts`, `src/services/crew.ts`, new pure helper, `src/store/*`, `src/http/routes/crew.ts`, and applicable MCP adapters and tests. 015 completes before 018 changes shared files. Use existing dependencies; run `PATH=/Users/egv/.nvm/versions/node/v24.1.0/bin:$PATH npm run test`, `npm run lint`, and `npm run typecheck` with the same PATH. Node 25 has a different native SQLite ABI. Run plugin `npx tsc --noEmit` and engine `npm run build` with that PATH too. Never launch real crews in tests.

Assumption: linked Git worktrees of one repository are peers regardless of `bbProject`. Different repositories and tenants remain isolated. Exercise this with a real temporary Git repository and linked worktree, while retaining each checkout for file work.
