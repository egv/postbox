# Plan 012 — Start a crew from bb chat (`/crew` + agent tool)

Spec: [spec.md](./spec.md) · Tasks: [tasks.md](./tasks.md) · Research/spike: [research.md](./research.md)

> Forward implementation plan (this feature is not yet built). It documents the
> design the tasks implement and references the spec's FR-001..FR-005 and the
> "Touch points" section. Constitution: no `interface{}`/`any`, no `time.Sleep`,
> keep it simple, delete old code rather than versioning it. Leave work in the
> checkout for operator review — no commits/branches/PRs.

## Goal

Let a crew be started from inside a bb thread — by typing `/crew <brief>` in the
composer or by asking the chatting agent — instead of only from the `bb postbox
crew` terminal CLI. The thread already knows its working repo, so no `--repo` is
typed: the engine resolves the repo from the thread id via `bb thread show
<threadId> --json` (verified: `environment.path`). The `bb postbox crew` CLI stays
untouched; this feature only adds two new entry points in front of the same
`CrewService.start`.

Two locked facts drive the design:

1. **The engine already shells `bb`.** `BbCliSpawner` runs `bb thread spawn` and
   confines paths with `canonicalizeRepoPath`. A `ThreadResolver` mirrors that
   exactly — run `bb thread show`, validate the `threadId` as a safe token, parse
   `environment.path`, confine it — reusing the spawner's `bbBin`/`repoRoots`/
   `requireAllowlist` knobs so no new config is introduced.
2. **Start-from-thread is a thin front door, not a new lifecycle.** The new
   endpoint resolves a `repoPath` and then calls the *same* `CrewService.start`
   with a `StartCrewRunInput` it assembles. Crew roles, 010 file config, config
   resolution, and lifecycle are all unchanged (spec non-goals).

## Approach

Engine-first, then plugin. Build order:

1. `ThreadResolver` + `BbCliThreadResolver` + `FakeThreadResolver`
   (`src/services/thread-resolver.ts`), wired into `container.ts` (FR-001).
2. `StartCrewFromThreadSchema` contract + `POST /crew/runs/from-thread` route that
   resolves the repo then calls `CrewService.start` (FR-002).
3. Plugin `startCrewFromThread` RPC + `postbox_start_crew` agent tool (FR-003).
4. `/crew` composer command — **spike first**, then direct-start or fallback
   (FR-004), recording the outcome in `research.md`.
5. Analyze, then verify (all checks green; 001–011 unaffected).

The engine never writes outside the resolved, canonicalized repo; an empty brief
is rejected by the contract (`minLength: 1`) before anything starts (FR-005).

### FR-001 — `ThreadResolver` (engine)

New `src/services/thread-resolver.ts`, mirroring `src/services/spawner.ts`:

```
export interface ThreadResolveResult { repoPath: string }

export interface ThreadResolver {
  resolve(threadId: string): Promise<ThreadResolveResult>;
}
```

- **`BbCliThreadResolver implements ThreadResolver`** — constructor takes the
  same env-derived knobs the spawner uses (`bbBin = process.env.BB_CLI ?? 'bb'`,
  `repoRoots = parseRepoRoots(process.env.POSTBOX_REPO_ROOTS)`,
  `requireAllowlist = process.env.AUTH_MODE === 'multi'`). No new config knob is
  added — it reuses the spawner's.
- **Validate the `threadId`** with the exported `safeToken(threadId, 'threadId')`
  from `spawner.ts` *before* it reaches argv, so a value like `--foo` or one with
  shell/flag metacharacters can never inject a CLI option or argument.
- **Run** `bb thread show <threadId> --json` via `node:child_process spawn`
  (argv array, never a shell string — same pattern as the spawner), capturing
  stdout. Parse the JSON and read `environment.path` tolerantly (a small
  `parseEnvironmentPath(out)` helper, mirroring the spawner's `parseThreadId`,
  returning `string | null`). A non-zero exit, unparseable JSON, or a missing
  `environment.path` → a typed `PostboxError` (unknown/unresolvable thread), never
  an uncaught throw.
- **Confine** the parsed path with `canonicalizeRepoPath(path, repoRoots,
  requireAllowlist)` (reject null bytes, require absolute, resolve symlinks on
  both sides, enforce the allowlist in multi mode). The resolver returns only the
  canonicalized `repoPath`.
- **`FakeThreadResolver implements ThreadResolver`** — constructed with a
  `Map<threadId, repoPath>` (or a record); `resolve` returns the mapped path or
  throws the same typed `PostboxError` for an unknown thread. Used by the resolver
  unit tests and the route tests so no real `bb` is shelled in CI.

**Wiring:** add `resolver: ThreadResolver` to `buildServices` with a default of
`new BbCliThreadResolver()` (same shape as the existing `spawner` param), add it
to the `Services` interface as `threadResolver`, and expose it on the returned
services object. No other service depends on it — only the new route.

### FR-002 — Start-from-thread endpoint (engine)

**Contract** — in `src/contracts/crew.ts`, add:

```
export const StartCrewFromThreadSchema = Type.Object(
  {
    threadId: Type.String({ minLength: 1 }),
    brief: Type.String({ minLength: 1 }),
    workers: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
    isolation: Type.Optional(
      Type.Union([Type.Literal('shared'), Type.Literal('worktree')]),
    ),
  },
  { $id: 'StartCrewFromThread', additionalProperties: false },
);
export type StartCrewFromThreadInput = Static<typeof StartCrewFromThreadSchema>;
```

The `threadId`/`brief` `minLength: 1` plus `additionalProperties: false` mean an
empty brief or unexpected field is rejected by Fastify's schema validation before
the handler runs (FR-005: a bad/empty brief starts nothing). `workers` reuses the
exact bounds `StartCrewRunSchema.config.workerConcurrency` uses (1..10); the
`threadId` is still re-validated as a `safeToken` inside the resolver (defense in
depth). (OpenAPI note: the repo does not register crew schemas in an `openapi.ts`
today — `grep` finds no such registration — so no OpenAPI change is required; if a
future `openapi.ts` registers peers, add this `$id` alongside them.)

**Route** — in `src/http/routes/crew.ts`, add next to `POST /crew/runs`:

```
app.post<{ Body: StartCrewFromThreadInput }>(
  '/crew/runs/from-thread',
  { schema: { body: StartCrewFromThreadSchema } },
  async (request, reply) => {
    const caller = requireCaller(resolveAuth(services, request));
    const { repoPath } = await services.threadResolver.resolve(request.body.threadId);
    const run = await services.crew.start(caller, {
      brief: request.body.brief,
      workingContext: {
        repoPath,
        ...(request.body.isolation ? { isolation: request.body.isolation } : {}),
      },
      ...(request.body.workers
        ? { config: { workerConcurrency: request.body.workers } }
        : {}),
    });
    void reply.status(201).send({ id: run.id, state: run.state, createdAt: run.createdAt });
  },
);
```

**Param mapping (locked):**

- `workers?` → `config.workerConcurrency` (the elastic worker cap; omitted when
  unset so the 010 file config / global default still applies).
- `isolation?` → `workingContext.isolation` (`shared` | `worktree`); omitted when
  unset so `CrewService.start`'s default holds.
- resolved `repoPath` → `workingContext.repoPath`.
- `brief` → `brief` verbatim.

The response shape is byte-identical to `POST /crew/runs` (`{ id, state,
createdAt }`, 201). **Errors:** the resolver's typed `PostboxError` (unknown /
unresolvable thread) propagates through the shared error handler to a clear HTTP
status; an empty brief / unknown thread therefore starts nothing. The handler
does **not** re-implement any start logic — it only resolves the repo and
delegates to the existing `CrewService.start`.

### FR-003 — Agent tool `postbox_start_crew` (plugin)

- **RPC** in `bb-plugin-postbox/server.ts`: add `startCrewFromThread` to the RPC
  contract and `bb.rpc.register`, with a zod input mirroring the engine contract
  (`threadId: z.string().min(1)`, `brief: z.string().min(1)`, `workers:
  z.number().int().min(1).max(10).optional()`, `isolation: z.enum(['shared',
  'worktree']).optional()`). The handler `engineFetch`-POSTs `/crew/runs/from-thread`
  with the credential injected server-side (same pattern as the existing crew RPCs)
  and returns the engine's `{ id, state, createdAt }`.
- **Tool** in `bb-plugin-postbox/crew-tools.ts`: `bb.agents.registerTool` named
  `postbox_start_crew` with params `{ brief, workers?, isolation? }` (no
  `threadId` param — it comes from `ctx.threadId`). The handler calls the
  `startCrewFromThread` RPC with `ctx.threadId` + the params and returns a short
  confirmation containing the run id and a deep link (the `@thread:<id>` / panel
  deep-link style already used elsewhere in the plugin) so the operator can open
  the run in the Postbox panel. The chatting agent can thus start a crew for
  *this* repo when asked in plain language.
- The existing `bb postbox crew` CLI and the other registered crew tools are
  untouched.

### FR-004 — `/crew` composer command (plugin UI) + spike

`app.composer.experimental_registerCommand` with id `crew`, trigger `/`. Because
it is unverified whether the composer command's `run` handler can obtain the
current thread id and call the plugin RPC, **T5 spikes this first** and records
the outcome in [research.md](./research.md):

- **If the handler can get the thread id and call the RPC:** the `run` handler
  takes the composer draft text as the brief, calls `startCrewFromThread` (the
  FR-002 path via the FR-003 RPC), clears the draft, and surfaces the run link.
- **If it can't (fallback):** the handler replaces the draft with a ready-to-send
  prompt (e.g. `Start a Postbox crew for this repo: <brief>`) that the chatting
  agent then runs via the `postbox_start_crew` tool (FR-003). Same outcome (a crew
  for this thread's repo), one hop later.

Either way a non-empty brief is required; an empty draft starts nothing. The live
`/crew` behavior is an **operator live-check** (like the 002/003 UI checks) — the
run is not blocked on it.

### FR-005 — Discoverable + safe

Both entry points funnel through `CrewService.start`, so the run shows up in the
Postbox panel exactly like a CLI-started run, and both return the run id / deep
link. Safety is structural: `threadId` is `safeToken`-validated before argv; the
resolved path is `canonicalizeRepoPath`-confined (allowlist in multi mode) so no
engine write touches anything outside the resolved repo; and the contract's
`minLength: 1` brief means a bad/empty brief starts nothing.

## Testing (acceptance)

- **Resolver token validation:** `BbCliThreadResolver` rejects a `threadId` with
  flag/argv-injection shapes (`--foo`, metacharacters) via `safeToken` before any
  shell-out (assert it never spawns). (`tests/unit`)
- **Resolver path confinement:** a resolved `environment.path` outside the
  allowlist / with traversal / via a symlink escape is rejected by
  `canonicalizeRepoPath`; a valid in-allowlist path is returned canonicalized.
  Driven with `FakeThreadResolver` and a stubbed `bb` output. (`tests/unit`)
- **From-thread route resolves + starts:** with `FakeThreadResolver` mapping a
  known thread → an allowed repo, `POST /crew/runs/from-thread` returns `201 {
  id, state, createdAt }` and starts a run against that repo; `workers` →
  `workerConcurrency` and `isolation` → `workingContext.isolation` are honored.
- **From-thread route rejects:** an unknown thread → the resolver's typed error
  (clear non-2xx); an empty brief → schema rejection (nothing starts).
- **Agent-tool request shaping:** `postbox_start_crew` forwards `ctx.threadId` +
  params to the `startCrewFromThread` RPC and returns the run id + deep link.
- **Composer `/crew`:** operator live-check only; the spike outcome is recorded in
  `research.md` (not a CI gate).
- **No regression to 001–011:** the `bb postbox crew` CLI and `POST /crew/runs`
  are unchanged; crew lifecycle/roles/config resolution untouched.
- Full gate: `npm run build`, `npm test`, `npm run lint`, and
  `cd bb-plugin-postbox && npx tsc --noEmit`.

## Non-goals (from spec)

Streaming crew progress into the chat thread (watch it in the panel); starting a
crew in a *different* repo than the thread's (`--repo` stays on the CLI for
cross-repo); and any change to the crew lifecycle, roles, or config resolution
(010 file config still applies to the resolved repo).
