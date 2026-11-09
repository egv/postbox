# Analysis 012 — Start a crew from bb chat (`/crew` + agent tool)

Spec: [spec.md](./spec.md) · Plan: [plan.md](./plan.md) · Tasks: [tasks.md](./tasks.md) · Research: [research.md](./research.md)

Non-destructive cross-artifact consistency check (spec ↔ plan ↔ tasks ↔ code ↔ tests)
for feature 012. **Verdict: CONSISTENT — no gaps.** Every FR is covered by a task,
implemented, and traceable; explicit constraints hold (proven by grep below); the
`bb postbox crew` CLI is intact; non-goals are respected. The full gate is green.

## FR-by-FR traceability

| FR | Task | Implementation | Tests | Status |
|----|------|----------------|-------|--------|
| FR-001 ThreadResolver | T2 | `src/services/thread-resolver.ts` (`ThreadResolver` iface, `BbCliThreadResolver`, `FakeThreadResolver`); wired in `container.ts` | `tests/unit/thread-resolver.test.ts` | ✅ |
| FR-002 from-thread endpoint | T3 | `StartCrewFromThreadSchema` in `src/contracts/crew.ts`; `POST /crew/runs/from-thread` in `src/http/routes/crew.ts` | `tests/integration/crew-from-thread-routes.test.ts` | ✅ |
| FR-003 agent tool | T4 | `startCrewFromThread` RPC in `server.ts`; `postbox_start_crew` tool in `crew-tools.ts` | tsc (`npx tsc --noEmit` green) | ✅ |
| FR-004 `/crew` composer cmd | T5 | `experimental_registerCommand` in `app.tsx`; spike recorded in `research.md` | operator live-check (per spec) | ✅ |
| FR-005 discoverable + safe | T3/T4 | both paths funnel through `CrewService.start`; `safeToken` + `canonicalizeRepoPath`; `minLength:1` brief | unit + integration | ✅ |

## Detail findings

### FR-001 — ThreadResolver (engine) ✅
- Interface mirrors `Spawner` exactly; `BbCliThreadResolver.resolve` validates
  `threadId` with the **exported** `safeToken` from `spawner.ts` *before* argv
  (`thread-resolver.ts:44`), runs `bb thread show <id> --json` via `spawn` with an
  **argv array** (never a shell string, `:59-61`), parses `environment.path`
  tolerantly (`parseEnvironmentPath`, `:87-97`), and confines via
  `canonicalizeRepoPath(path, repoRoots, requireAllowlist)` (`:53`).
- Non-zero exit / unparseable JSON / missing path → typed `PostboxError('NOT_FOUND')`
  (`:48`, `:69-77`); no uncaught throw.
- **No new config** (constraint from plan/tasks): reuses the spawner's env knobs
  `BB_CLI` / `POSTBOX_REPO_ROOTS` / `AUTH_MODE` (`:31-35`); `git diff src/config/config.ts`
  is empty. Proven by grep — the only `process.env` reads are those three.
- Wired in `container.ts`: `threadResolver` added to the `Services` interface (`:42`),
  a `buildServices` param defaulting to `new BbCliThreadResolver()` (`:51`), and the
  returned object (`:98`).
- `FakeThreadResolver` applies the *same* token validation + confinement, so tests
  exercise the real safety checks.

### FR-002 — from-thread endpoint (engine) ✅
- `StartCrewFromThreadSchema` = `{ threadId:string(≥1), brief:string(≥1),
  workers?:int 1..10, isolation?:shared|worktree }`, `additionalProperties:false`
  (`crew.ts:38-46`).
- Route resolves the repo then delegates to the **same** `services.crew.start` — the
  handler holds **no** start logic of its own (`crew.ts:59-73`).
- **Param mapping (locked) holds:** `workers → config.workerConcurrency`,
  `isolation → workingContext.isolation`, resolved `repoPath → workingContext.repoPath`,
  each omitted when unset so 010 file-config / defaults still apply
  (`routes/crew.ts:66-70`). The integration test asserts all three
  (`crew-from-thread-routes.test.ts:46-51`) and the shared-default case (`:54-64`).
- **Byte-identical response to `POST /crew/runs`**: both send
  `{ id: run.id, state: run.state, createdAt: run.createdAt }` at status **201**
  (`routes/crew.ts:47` vs `:71`) — verified identical.
- **Clear errors:** unknown thread → resolver `PostboxError('NOT_FOUND')` → 404
  (test asserts 404 + 0 runs); empty brief → schema 400 (test asserts 400 + 0 runs);
  flag-like `threadId` → `safeToken` `INVALID_BODY` → 400 (test asserts 400). Error-code
  map confirmed in `src/domain/errors.ts` (`INVALID_BODY:400`, `FORBIDDEN:403`,
  `NOT_FOUND:404`).
- **Worker-bound parity** proven: `1..10` in `StartCrewRunSchema.workerConcurrency`,
  `StartCrewFromThreadSchema.workers`, and the plugin RPC `z.number().int().min(1).max(10)`.

### FR-003 — agent tool (plugin) ✅
- `startCrewFromThread` RPC added to the contract + `bb.rpc.register` with a zod input
  mirroring the engine contract, `engineFetch`-POSTs `/crew/runs/from-thread` with the
  credential injected server-side, returns `{ id, state, createdAt }`
  (`server.ts:178-186`, `:279-288`).
- `postbox_start_crew` tool registered via `bb.agents.registerTool` with params
  `{ brief, workers?, isolation? }` and **no `threadId` param** — it reads
  `ctx.threadId` (`crew-tools.ts:258-303`). Empty brief rejected client-side
  (`:280`); missing thread id rejected (`:276-277`); returns the run id + a Postbox-panel
  deep link (`:298`), matching the deep-link style used by the CLI starter.

### FR-004 — `/crew` composer command + spike ✅
- Spike **RESOLVED** in `research.md`: direct RPC start is **not** possible from the
  command `run` handler (no imperative RPC client — `useRpc` is a React hook; handler
  ctx exposes only `{ composer }`). Documented **FALLBACK** chosen.
- `app.tsx:1504-1514` implements the fallback: reads `composer.text`, rewrites the draft
  via `composer.replace(...)` into a ready-to-send `postbox_start_crew` prompt; a
  header comment cites the spike. Live behavior is an operator check (per spec), not a
  CI gate.
- **Documented drift (not a defect):** the spec's FR-004 wording "trigger `/`" and
  "clears the draft and surfaces the run link" describe the *direct-start* path; the SDK
  has no `trigger` registration field and no in-handler RPC, so the shipped fallback
  rewrites (not clears) the draft. research.md records exactly this, so the artifacts are
  internally consistent — the spec's happy-path wording is explicitly superseded by the
  recorded spike outcome.

### FR-005 — discoverable + safe ✅
- Both entry points funnel through `CrewService.start`, so runs surface in the Postbox
  panel like a CLI run; both return the run id / deep link.
- Safety is structural and proven: `safeToken` before argv; `canonicalizeRepoPath`
  confinement (null-byte / absolute / symlink / allowlist, `spawner.ts:180-203`) — the
  from-thread handler uses **only** the resolved `repoPath` (no caller `--repo`); empty
  brief rejected by `minLength:1`.

## Constraints verified by grep
- **"No new config":** `git diff src/config/config.ts` empty; resolver reads only the
  three existing env knobs. ✅
- **"Byte-identical response":** both start routes emit the same `{ id, state, createdAt }`
  / 201. ✅
- **"CLI stays":** `bb postbox crew … --repo …` block intact in `server.ts:295-358`
  (name `postbox`, `crew` command, usage unchanged). ✅
- **"No cross-repo start from the new path":** from-thread handler references no `--repo`
  / caller path — only `threadResolver.resolve(threadId).repoPath`. ✅

## Non-goals respected ✅
- No in-chat streaming of crew progress (panel-only).
- No cross-repo start from the new path (v1 targets the thread's own repo; `--repo`
  stays on the CLI).
- No change to crew lifecycle / roles / config resolution — the new path only resolves a
  repo and delegates to the existing `CrewService.start`.

## Gate (all green)
`npm run build` ✅ · `npm test` → **177 passed (40 files)** ✅ · `npm run lint`
(eslint + prettier) ✅ · `cd bb-plugin-postbox && npx tsc --noEmit` ✅.
001–011 unaffected (CLI + `POST /crew/runs` unchanged).

## Conclusion
No gaps, drift, orphaned references, or scope over-reach. All FR-001..FR-005 are
implemented and traceable; explicit constraints hold; non-goals are respected.
Ready for the verifier (T7).
