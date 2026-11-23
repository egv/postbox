// bb-plugin-postbox — backend entry.
//
// This is a thin, credential-holding proxy in front of the Postbox engine
// (feature 001). The frontend (app.tsx) calls ONLY these RPC methods; this
// server is the sole holder of the engine base URL and (multi mode) the bearer
// token, which it injects server-side. The token is never returned to the
// client (SC-005). Every method returns a typed EngineResult so the panel can
// render explicit connected / unreachable / unauthorized states (FR-013).
import { dirname, join } from "node:path";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { registerCrewTools } from "./crew-tools";
import { decisionUsage, workerDecisionRequest } from "./lib/worker-decision";
import { reopenUsage, reviewReopenRequest } from "./lib/review-reopen";
// Feature 013: run the engine embedded in this (bb-managed) plugin process by
// default — no separate daemon to start or babysit. The engine is vendored into
// the plugin as a self-contained bundle (`bb plugin install` forbids server
// imports that escape the plugin dir), with `better-sqlite3` kept external and
// resolved from the plugin's own node_modules. Regenerate with
// `npm run build:plugin-engine` (see root package.json) whenever src/ changes.
import { startEmbeddedEngine, type EmbeddedEngine } from "./vendor/engine.mjs";

/**
 * Resolve the embedded engine's SQLite path. Prefer an explicit `POSTBOX_DB`,
 * else a `postbox.db` sibling of this plugin's own bb-managed database (a
 * sanctioned, writable, persistent, plugin-scoped dir), else a home fallback.
 */
function resolveEmbeddedDbPath(bb: BbPluginApi): string {
  const chosen =
    process.env.POSTBOX_DB ??
    (() => {
      try {
        return join(dirname(bb.storage.database().name), "postbox.db");
      } catch {
        return join(homedir(), ".postbox", "postbox.db");
      }
    })();
  mkdirSync(dirname(chosen), { recursive: true });
  return chosen;
}

/**
 * Boot the embedded engine in THIS process and wire its teardown to the plugin
 * lifecycle. Returns the in-process base URL the panel RPCs and crew tools talk
 * to — so there is no external daemon in the normal path.
 */
async function bootEmbeddedEngine(bb: BbPluginApi): Promise<EmbeddedEngine> {
  const dbPath = resolveEmbeddedDbPath(bb);
  const engine = await startEmbeddedEngine(dbPath);
  bb.onDispose(engine.dispose);
  bb.log.info(`postbox engine embedded (db ${dbPath}) listening at ${engine.baseUrl}`);
  return engine;
}

/** Result envelope: the raw engine payload, or a typed connection error. */
export type ConnectionErrorCode = "unreachable" | "unauthorized" | "engineError";
export type EngineResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ConnectionErrorCode; message: string } };

// Display types the frontend casts engine payloads to (the engine is the
// source of truth and already validated these shapes).
export interface RunSummary {
  id: string;
  title: string;
  state: string;
  createdAt: string;
  counts: { tasks: number; shipped: number; needsHuman: number; failed: number; blocked: number };
}
export interface RunDetail {
  id: string;
  title: string;
  state: string;
  createdAt: string;
  summary: Record<string, unknown> | null;
  members: Array<{
    id: string;
    role: string;
    state: string;
    bbThreadId: string | null;
    currentActivity: string | null;
  }>;
  tasks: Array<{
    id: string;
    description: string;
    dependsOn: string[];
    state: string;
    claimedBy: string | null;
    attempt: number;
  }>;
}
export interface ActivityItem {
  id: string;
  kind: string;
  actorId: string | null;
  role: string | null;
  taskId: string | null;
  summary: string;
  detail: string | null;
  createdAt: string;
}

/** The orchestration behavior a role plugs into (feature 006 FR-001). */
export type RoleKind = "coordinator" | "worker" | "reviewer";

/** An editable role definition mirrored from the engine (feature 006). */
export interface RoleDef {
  key: string;
  label: string;
  kind: RoleKind;
  description: string;
  prompt: string;
  model: string | null;
  tags: string[];
}

/**
 * A single role override from a repo's `.postbox/crew.yaml` (feature 010): every
 * field is optional — a patch over the matching global role, not a replace.
 */
export interface RolePatch {
  label?: string;
  kind?: RoleKind;
  description?: string;
  prompt?: string;
  model?: string | null;
  tags?: string[];
}

/** The parsed shape of a repo's `.postbox/crew.yaml` (feature 010 FR-002). */
export interface CrewFileConfig {
  maxParallelWorkers?: number;
  roles?: Record<string, RolePatch>;
}

/**
 * GET/PUT `/crew/projects/config` view (feature 010 FR-003): the parsed file
 * config, the resolved file path (so the panel can show the scope is file-backed),
 * and the merged effective roles + worker cap the engine would run with.
 */
export interface ProjectConfigView {
  repoPath: string;
  configPath: string;
  config: CrewFileConfig;
  roles: RoleDef[];
  maxParallelWorkers: number | null;
}

const runIdInput = z.object({ runId: z.string().min(1) });

// Feature 006 (FR-006): the fields the GLOBAL settings pane may write. `kind` is
// only honored for new custom roles; the engine rejects changing a built-in's
// kind. (Feature 010 FR-005: per-project role overrides now live in the repo's
// .postbox/crew.yaml, edited via the config RPCs below — these role RPCs are
// global-only.)
const roleUpsertInput = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(["coordinator", "worker", "reviewer"]),
  description: z.string(),
  prompt: z.string(),
  model: z.union([z.string(), z.null()]),
  // Feature 007 (FR-001): capability tags the planner routes over; forwarded
  // unchanged to the engine, which validates/dedupes them. Defaults to [] so a
  // caller that omits tags still sends the array the engine requires.
  tags: z.array(z.string()).default([]),
});

// Feature 010 (FR-003): the per-project crew config written to the repo's
// `.postbox/crew.yaml`. Every role field is an optional patch over the matching
// global role; the engine re-validates tokens/kinds, so the schema stays
// permissive. `maxParallelWorkers` omitted = use the global default.
const rolePatchInput = z.object({
  label: z.string().optional(),
  kind: z.enum(["coordinator", "worker", "reviewer"]).optional(),
  description: z.string().optional(),
  prompt: z.string().optional(),
  model: z.union([z.string(), z.null()]).optional(),
  tags: z.array(z.string()).optional(),
});
const crewFileConfigInput = z.object({
  maxParallelWorkers: z.number().int().min(1).optional(),
  roles: z.record(z.string(), rolePatchInput).optional(),
});

export const rpcContract = defineRpcContract({
  listRuns: { input: z.null(), output: z.unknown() },
  getRun: { input: runIdInput, output: z.unknown() },
  getActivity: { input: runIdInput, output: z.unknown() },
  pauseRun: { input: runIdInput, output: z.unknown() },
  resumeRun: { input: runIdInput, output: z.unknown() },
  cancelRun: { input: runIdInput, output: z.unknown() },
  steerRun: {
    input: runIdInput.extend({ guidance: z.string().trim().min(1).max(4000) }),
    output: z.unknown(),
  },
  // Feature 006 (FR-006): the GLOBAL role + model defaults (feature 010 FR-005:
  // no project scope — the project config is file-backed, see below).
  listRoles: { input: z.null(), output: z.unknown() },
  listModels: { input: z.null(), output: z.unknown() },
  upsertRole: { input: roleUpsertInput, output: z.unknown() },
  deleteRole: { input: z.object({ key: z.string().min(1) }), output: z.unknown() },
  // Feature 010 (FR-003/FR-004): the per-project crew config lives in the repo at
  // <repo>/.postbox/crew.yaml — the single source of truth. GET returns the parsed
  // file + the merged effective roles the panel shows + the resolved file path;
  // PUT validates and writes the file (an uncommitted change the operator commits).
  getProjectConfig: {
    input: z.object({ repoPath: z.string().min(1) }),
    output: z.unknown(),
  },
  setProjectConfig: {
    input: z.object({ repoPath: z.string().min(1), config: crewFileConfigInput }),
    output: z.unknown(),
  },
  // Feature 012 (FR-002/FR-003/FR-004): start a crew for a bb thread's own repo.
  // The engine resolves the repo from `threadId` (no path typed), then starts as
  // POST /crew/runs would. Used by the postbox_start_crew agent tool and the
  // /crew composer command. `workers` maps to workerConcurrency, `isolation` to
  // the working context's isolation; a bad/empty brief is rejected by the engine.
  startCrewFromThread: {
    input: z.object({
      threadId: z.string().min(1),
      brief: z.string().min(1),
      workers: z.number().int().min(1).max(10).optional(),
      isolation: z.enum(["shared", "worktree"]).optional(),
    }),
    output: z.unknown(),
  },
});

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("postbox panel loaded");

  const settings = bb.settings.define({
    workerDecisionApproval: {
      type: "string",
      label: "Resolved worker decision (thread/run/task/failure event; blank disables)",
      default: "",
    },
    reviewReopenApproval: {
      type: "string",
      label: "Single review retry authorization (thread/run/task/attempt; blank disables)",
      default: "",
    },
    engineBaseUrl: {
      type: "string",
      label: "External engine base URL (blank = run the engine in-process)",
      default: "",
    },
    engineToken: {
      type: "string",
      label: "Engine bearer token (external multi-user engine only)",
      secret: true,
      default: "",
    },
  });
  const { engineBaseUrl, engineToken } = await settings.get();

  // Feature 013: by default run the engine embedded in this process (no daemon).
  // A non-blank engineBaseUrl overrides that and points at an external engine
  // (the remote / multi-user path), which can be re-introduced deliberately.
  const override = engineBaseUrl.trim();
  let base: string;
  let embeddedEngine: EmbeddedEngine | undefined;
  if (override === "") {
    embeddedEngine = await bootEmbeddedEngine(bb);
    base = embeddedEngine.baseUrl;
  } else {
    base = override.replace(/\/+$/, "");
    bb.log.info(`postbox using external engine at ${base}`);
  }

  /** Call the engine HTTP API with the credential injected server-side. */
  async function engineFetch<T>(
    path: string,
    init?: { method?: string; body?: unknown },
  ): Promise<EngineResult<T>> {
    // Only send a JSON content-type with an actual body (bodyless POSTs like
    // pause/resume/cancel would otherwise trip Fastify's empty-JSON-body guard).
    const headers: Record<string, string> = {};
    if (init?.body !== undefined) headers["content-type"] = "application/json";
    if (engineToken) {
      headers.authorization = `Bearer ${engineToken}`;
    } else {
      // Local (unauthenticated) engine: identify the panel as an operator actor.
      headers["x-postbox-actor"] = "postbox-panel";
    }
    try {
      const res = await fetch(`${base}/v1${path}`, {
        method: init?.method ?? "GET",
        headers,
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      if (res.status === 401) {
        return {
          ok: false,
          error: { code: "unauthorized", message: "engine rejected credential" },
        };
      }
      if (!res.ok && res.status !== 204) {
        return {
          ok: false,
          error: { code: "engineError", message: `engine returned ${res.status}` },
        };
      }
      const data = res.status === 204 ? (null as T) : ((await res.json()) as T);
      return { ok: true, data };
    } catch {
      return { ok: false, error: { code: "unreachable", message: "cannot reach the engine" } };
    }
  }

  bb.rpc.register(rpcContract, {
    listRuns: () => engineFetch<RunSummary[]>("/crew/runs"),
    getRun: ({ runId }) => engineFetch<RunDetail>(`/crew/runs/${encodeURIComponent(runId)}`),
    getActivity: ({ runId }) =>
      engineFetch<ActivityItem[]>(`/crew/runs/${encodeURIComponent(runId)}/activity`),
    pauseRun: ({ runId }) =>
      engineFetch(`/crew/runs/${encodeURIComponent(runId)}/pause`, { method: "POST" }),
    resumeRun: ({ runId }) =>
      engineFetch(`/crew/runs/${encodeURIComponent(runId)}/resume`, { method: "POST" }),
    cancelRun: ({ runId }) =>
      engineFetch(`/crew/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }),
    steerRun: ({ runId, guidance }) =>
      engineFetch(`/crew/runs/${encodeURIComponent(runId)}/guidance`, {
        method: "POST",
        body: { guidance },
      }),
    listRoles: () => engineFetch<{ roles: RoleDef[] }>("/crew/roles"),
    listModels: () => engineFetch<{ models: string[] }>("/models"),
    upsertRole: ({ key, ...body }) =>
      engineFetch<RoleDef>(`/crew/roles/${encodeURIComponent(key)}`, { method: "PUT", body }),
    deleteRole: ({ key }) =>
      engineFetch(`/crew/roles/${encodeURIComponent(key)}`, { method: "DELETE" }),
    getProjectConfig: ({ repoPath }) =>
      engineFetch<ProjectConfigView>(
        `/crew/projects/config?repoPath=${encodeURIComponent(repoPath)}`,
      ),
    setProjectConfig: ({ repoPath, config }) =>
      engineFetch<ProjectConfigView>("/crew/projects/config", {
        method: "PUT",
        body: { repoPath, config },
      }),
    startCrewFromThread: ({ threadId, brief, workers, isolation }) =>
      engineFetch<{ id: string; state: string; createdAt: string }>("/crew/runs/from-thread", {
        method: "POST",
        body: {
          threadId,
          brief,
          ...(workers ? { workers } : {}),
          ...(isolation ? { isolation } : {}),
        },
      }),
  });

  // Feature 003: contribute the crew agent tools so spawned crew agents can
  // drive their run, and a one-liner starter.
  registerCrewTools(bb, { baseUrl: base, token: engineToken });

  const crewUsage = [
    "Usage:",
    `  ${reopenUsage}`,
    `  ${decisionUsage}`,
    '  bb postbox crew "<brief>" --repo <path> [--project <id>] [--workers N] [--isolation shared|worktree]',
    "              [--model-planner X --model-worker Y --model-reviewer Z]",
    "--project is usually auto-resolved from --repo; pass it for a worktree whose",
    "path is not a registered project source (see `bb project list`).",
    "Starts a self-driving crew: spawns planner/worker/reviewer agents that plan,",
    "work, and review the brief in <path> until done. Watch it in the Postbox panel.",
  ].join("\n");

  bb.cli.register({
    name: "postbox",
    summary: "Postbox crew control",
    commands: [
      { name: "resolve-decision", summary: "Resume one worker task after its owner decision", usage: decisionUsage },
      { name: "reopen-review", summary: "Reopen one authorized task after an exhausted review", usage: reopenUsage },
      {
        name: "crew",
        summary: "Start a self-driving crew from a brief + repo",
        usage: 'bb postbox crew "<brief>" --repo <path> [--workers N] [--isolation shared|worktree]',
      },
    ],
    async run(argv, ctx) {
      const [command, ...rest] = argv;
      if (command === "resolve-decision") {
        try {
          if (!embeddedEngine) throw new Error("Worker decision resolution requires the embedded engine");
          const request = workerDecisionRequest(rest, ctx, (await settings.get()).workerDecisionApproval);
          await embeddedEngine.resolveDecision(request);
          return {exitCode: 0, stdout: `Decision recorded for ${request.taskKey}; verify the worker claim.`};
        } catch (error) {
          return {exitCode: 1, stderr: error instanceof Error ? error.message : "Decision resolution failed"};
        }
      }
      if (command === "reopen-review") {
        try {
          if (!embeddedEngine) throw new Error("Review reopening requires the embedded engine");
          const request = reviewReopenRequest(rest, ctx, (await settings.get()).reviewReopenApproval);
          await embeddedEngine.reopenReview(request);
          return {exitCode: 0, stdout: `Reopened ${request.taskKey} attempt ${request.attempt}. Check the crew for an actual claim.`};
        } catch (error) {
          return {exitCode: 1, stderr: error instanceof Error ? error.message : "Review reopen failed"};
        }
      }
      if (command !== "crew") return { exitCode: 0, stdout: crewUsage };

      const flag = (name: string): string | undefined => {
        const i = rest.indexOf(name);
        return i >= 0 && i + 1 < rest.length ? rest[i + 1] : undefined;
      };
      const positional = rest.filter((a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--"));
      const brief = positional.join(" ").trim();
      const repo = flag("--repo");
      if (brief === "" || repo === undefined || repo.trim() === "") {
        return { exitCode: 1, stderr: `A brief and --repo are required.\n\n${crewUsage}` };
      }
      const workers = Number.parseInt(flag("--workers") ?? "2", 10);
      const isolation = flag("--isolation") === "worktree" ? "worktree" : "shared";
      // `bb thread spawn` requires a project; the engine resolves it from --repo
      // when possible, but a worktree whose path isn't a registered project source
      // needs it explicitly. `bb project list` shows the ids.
      const bbProject = flag("--project");
      const models: Record<string, string> = {};
      for (const [k, v] of [
        ["planner", flag("--model-planner")],
        ["worker", flag("--model-worker")],
        ["reviewer", flag("--model-reviewer")],
      ] as const) {
        if (v) models[k] = v;
      }

      const body = {
        brief,
        workingContext: { repoPath: repo, isolation, ...(bbProject ? { bbProject } : {}) },
        config: {
          mode: "autonomous",
          workerConcurrency: Number.isFinite(workers) ? workers : 2,
          ...(Object.keys(models).length ? { models } : {}),
        },
      };
      const res = await engineFetch<{ id: string }>("/crew/runs", { method: "POST", body });
      if (!res.ok) {
        return { exitCode: 1, stderr: `Could not start the crew: ${res.error.message}` };
      }
      const runId = res.data.id;
      const link = `the Postbox panel → Crew runs → ${runId}`;
      return {
        exitCode: 0,
        stdout: `Started crew run ${runId}. Watch it in ${link}.`,
      };
    },
  });

  bb.onDispose(() => bb.log.info("postbox panel disposed"));
}
