# Tasks 012 — Start a crew from bb chat (`/crew` + agent tool)

Dependency-ordered, FR-referenced task graph for feature 012. Each task names the
files it touches and is independently reviewable. Engine work precedes plugin
work; the two new entry points (agent tool, composer command) are separate units
in front of one shared engine endpoint. This list mirrors the live crew task
graph (t1-docs .. t7-verify).

> Constitution: no `interface{}`/`any`, no `time.Sleep`, keep it simple, delete
> old code rather than versioning it. Before reporting any task run `npm run build`,
> `npm test`, `npm run lint`, and `cd bb-plugin-postbox && npx tsc --noEmit`. No
> commits/branches/PRs — leave work in the checkout for operator review.
>
> Keep 001–011 green: the `bb postbox crew` CLI stays untouched, `POST /crew/runs`
> and the crew lifecycle/roles/010 file-config resolution are unchanged, and the
> new start-from-thread path only resolves a repo and delegates to the existing
> `CrewService.start`.

## T1 — DOCS (spec-kit artifacts) · no FR (process)
Write `specs/012-start-crew-from-chat/plan.md`, this `tasks.md`, and
`specs/012-start-crew-from-chat/research.md` (with a SPIKE section placeholder for
FR-004, filled by T5). Cover the approach and build order; the `ThreadResolver`
interface mirroring `Spawner`; the `StartCrewFromThreadSchema` contract delta
(`{ threadId, brief, workers?, isolation? }`); `POST /crew/runs/from-thread`; the
plugin `startCrewFromThread` RPC + `postbox_start_crew` tool; the `/crew` composer
command + spike; and the from-thread param mapping (`workers?` →
`config.workerConcurrency`, `isolation?` → `workingContext.isolation`, resolved
path → `workingContext.repoPath`). Reference FR-001..FR-005. No implementation
code. **Depends on:** —

## T2 — engine: `ThreadResolver` + `BbCliThreadResolver` + `FakeThreadResolver` · FR-001
Create `src/services/thread-resolver.ts`: a `ThreadResolver` interface (mirroring
`Spawner` in `src/services/spawner.ts`) with `resolve(threadId):
Promise<{ repoPath }>`. `BbCliThreadResolver` runs `bb thread show <threadId>
--json` (argv array via `node:child_process spawn`, never a shell string),
validates `threadId` with the exported `safeToken` from `spawner.ts` BEFORE it
reaches argv, parses `environment.path` from the JSON tolerantly (a
`parseEnvironmentPath` helper mirroring the spawner's `parseThreadId`), and
confines the path via `canonicalizeRepoPath(path, repoRoots, requireAllowlist)`
(reuse the spawner's export). A non-zero exit / unparseable JSON / missing
`environment.path` → a typed `PostboxError` (unknown or unresolvable thread), never
an uncaught throw. `FakeThreadResolver` (constructed with a `threadId → repoPath`
map) for tests. Reuse the spawner's `bbBin`/`repoRoots`/`requireAllowlist` env
knobs — do NOT add new config. Wire into `src/services/container.ts` (add a
`resolver: ThreadResolver` param to `buildServices`, default
`new BbCliThreadResolver()`; add `threadResolver` to the `Services` interface and
the returned object). Unit tests (`tests/unit`): token validation rejects
flag/argv injection (asserts no spawn); path confinement rejects traversal /
symlink escape / out-of-allowlist and returns a canonicalized path for a valid
one. **Depends on:** T1

## T3 — engine: `POST /crew/runs/from-thread` endpoint + contract · FR-002, FR-005
Add `StartCrewFromThreadSchema` `{ threadId: string(minLength 1), brief:
string(minLength 1), workers?: integer 1..10, isolation?: shared|worktree }`
(`additionalProperties: false`) + `StartCrewFromThreadInput` to
`src/contracts/crew.ts` (if a future `openapi.ts` registers peer schemas, add the
`$id` there — the repo registers none today). Add `POST /crew/runs/from-thread`
in `src/http/routes/crew.ts` next to `POST /crew/runs`: resolve the repo via
`services.threadResolver.resolve(body.threadId)`, assemble a `StartCrewRunInput`
(`workingContext.repoPath` = resolved path; `isolation?` →
`workingContext.isolation`; `workers?` → `config.workerConcurrency`, each omitted
when unset), call `services.crew.start(caller, …)`, and return
`{ id, state, createdAt }` with status 201 — byte-identical to `POST /crew/runs`.
The handler must NOT re-implement any start logic. The resolver's typed
`PostboxError` for an unknown/unresolvable thread propagates via the shared error
handler; an empty brief is rejected by schema validation (nothing starts). Route
tests (`tests/integration` or wherever the crew route tests live): with
`FakeThreadResolver` the endpoint resolves + starts (and honors `workers`/
`isolation` mapping), rejects an unknown thread, and rejects an empty brief.
**Depends on:** T2

## T4 — plugin: `startCrewFromThread` RPC + `postbox_start_crew` agent tool · FR-003
In `bb-plugin-postbox/server.ts` add a `startCrewFromThread` RPC (extend the RPC
contract + `bb.rpc.register`) with a zod input mirroring the engine contract
(`threadId`, `brief`, `workers?`, `isolation?`) whose handler `engineFetch`-POSTs
`/crew/runs/from-thread` with the credential injected server-side (same pattern as
the existing crew RPCs) and returns the engine's `{ id, state, createdAt }`. In
`bb-plugin-postbox/crew-tools.ts` register `bb.agents.registerTool` named
`postbox_start_crew` with params `{ brief, workers?, isolation? }` (NO `threadId`
param): the handler reads `ctx.threadId`, calls the RPC, and returns a short
confirmation containing the run id + a `@thread`/panel deep link (reuse the
deep-link style already used elsewhere in the plugin). Keep the existing `bb
postbox crew` CLI and other crew tools untouched. Run the full gate (engine +
`cd bb-plugin-postbox && npx tsc --noEmit`) before reporting. **Depends on:** T3

## T5 — plugin: `/crew` composer command + SPIKE · FR-004
SPIKE FIRST: determine whether `app.composer.experimental_registerCommand`'s `run`
handler can obtain the current thread id and call the `startCrewFromThread` RPC.
Record the outcome (what the handler ctx exposes, which path was chosen) in
`specs/012-start-crew-from-chat/research.md`. If direct start is possible: register
command id `crew`, trigger `/`; the `run` handler takes the composer draft as the
brief, calls the RPC (the FR-002 path), clears the draft, and surfaces the run
link. If NOT: fall back to replacing the draft with a ready-to-send prompt (e.g.
`Start a Postbox crew for this repo: <brief>`) that the agent runs via
`postbox_start_crew` (FR-003). Implement in `bb-plugin-postbox/app.tsx` (or the app
entry). A non-empty brief is required (empty draft starts nothing). The live
`/crew` behavior is an OPERATOR live-check — do NOT block the run on it. Run the
full gate before reporting. **Depends on:** T4

## T6 — ANALYZE (analyzer role) · FR-001..FR-005 + acceptance
Non-destructive spec ↔ plan ↔ tasks ↔ code consistency check. Verify every FR is
covered and traceable: FR-001 `ThreadResolver`/`BbCliThreadResolver`/`FakeThread
Resolver` with `safeToken` validation + `canonicalizeRepoPath` confinement, wired
in `container.ts`, no new config; FR-002 `POST /crew/runs/from-thread` resolves
then delegates to `CrewService.start` with correct `workers`/`isolation` mapping,
clear errors for unknown thread / empty brief; FR-003 `startCrewFromThread` RPC +
`postbox_start_crew` tool using `ctx.threadId`, returning run id + deep link;
FR-004 `/crew` composer command with the spike outcome recorded in `research.md`
(direct start or documented fallback); FR-005 both entry points surface the run in
the panel + return a link, the `bb postbox crew` CLI is intact, no engine write
escapes the resolved repo, a bad/empty brief starts nothing. Confirm the non-goals
are respected (no in-chat streaming, no cross-repo start, no lifecycle/role/config
changes). Flag any gap, drift, or orphaned reference. Write
`specs/012-start-crew-from-chat/analysis.md`. Report — do not fix. **Depends on:**
T2, T3, T4, T5

## T7 — VERIFY (verifier role) · acceptance + all checks green
Run `npm run build`, `npm test`, `npm run lint`, then `cd bb-plugin-postbox &&
npx tsc --noEmit` — all GREEN, no regression to 001–011. Confirm the spec
acceptance criteria: (a) `POST /crew/runs/from-thread` resolves the repo from a
thread id and starts a crew against that repo, returning a run link — no `--repo`;
(b) `threadId`/path are validated (`safeToken`) and confined
(`canonicalizeRepoPath`); a bad/empty brief starts nothing; (c) the
`postbox_start_crew` tool starts a crew for the current thread's repo and returns
the run id + link; (d) the composer `/crew` spike outcome is recorded in
`research.md` (live behavior is an operator check, not a blocker); (e) 001–011
remain green and the `bb postbox crew` CLI still works. Report completed only if
the full gate passes and all acceptance criteria hold; otherwise report failed with
the exact failing command/output. Do NOT git commit. **Depends on:** T6
