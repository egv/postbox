// bb-plugin-postbox — backend entry.
//
// This is a thin, credential-holding proxy in front of the Postbox engine
// (feature 001). The frontend (app.tsx) calls ONLY these RPC methods; this
// server is the sole holder of the engine base URL and (multi mode) the bearer
// token, which it injects server-side. The token is never returned to the
// client (SC-005). Every method returns a typed EngineResult so the panel can
// render explicit connected / unreachable / unauthorized states (FR-013).
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { registerCrewTools } from "./crew-tools";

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
 * Per-project settings mirrored from the engine (feature 009 FR-002).
 * `maxParallelWorkers` null means "use the global default"; `effectiveMaxWorkers`
 * is the resolved value the panel displays.
 */
export interface ProjectSettingsView {
  projectPath: string;
  maxParallelWorkers: number | null;
  effectiveMaxWorkers: number;
}

const runIdInput = z.object({ runId: z.string().min(1) });

// Feature 009 (FR-001/FR-004): an optional project scope. Absent = the global
// defaults (today's behavior); a canonical repo path scopes the role read/write
// to that project. The engine canonicalizes the path, so we forward it verbatim.
const projectScope = { projectPath: z.string().min(1).optional() };

// Feature 006 (FR-006): the fields the settings pane may write. `kind` is only
// honored for new custom roles; the engine rejects changing a built-in's kind.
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
  // Feature 009 (FR-004): writes to this scope (global when omitted).
  ...projectScope,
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
  // Feature 006 (FR-006): role + model settings. Feature 009 (FR-004): an
  // optional projectPath scopes the read/write to a project (merged/effective
  // roles on read, override/revert on write); omit it for the global defaults.
  listRoles: {
    input: z.object({ ...projectScope }).nullable().default(null),
    output: z.unknown(),
  },
  listModels: { input: z.null(), output: z.unknown() },
  upsertRole: { input: roleUpsertInput, output: z.unknown() },
  deleteRole: {
    input: z.object({ key: z.string().min(1), ...projectScope }),
    output: z.unknown(),
  },
  // Feature 009 (FR-002/FR-004): per-project settings keyed by canonical repo
  // path — the Settings scope picker and max-workers field.
  listProjects: { input: z.null(), output: z.unknown() },
  getProjectSettings: {
    input: z.object({ projectPath: z.string().min(1) }),
    output: z.unknown(),
  },
  setProjectSettings: {
    input: z.object({
      projectPath: z.string().min(1),
      maxParallelWorkers: z.union([z.number().int().min(1), z.null()]),
    }),
    output: z.unknown(),
  },
});

export default async function plugin(bb: BbPluginApi) {
  bb.log.info("postbox panel loaded");

  const settings = bb.settings.define({
    engineBaseUrl: {
      type: "string",
      label: "Postbox engine base URL",
      default: "http://127.0.0.1:7000",
    },
    engineToken: {
      type: "string",
      label: "Engine bearer token (multi-user mode only)",
      secret: true,
      default: "",
    },
  });
  const { engineBaseUrl, engineToken } = await settings.get();
  const base = engineBaseUrl.replace(/\/+$/, "");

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

  /** A `?projectPath=` query for a scoped request, or "" for the global scope. */
  const scopeQuery = (projectPath?: string): string =>
    projectPath ? `?projectPath=${encodeURIComponent(projectPath)}` : "";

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
    listRoles: (input) =>
      engineFetch<{ roles: RoleDef[] }>(`/crew/roles${scopeQuery(input?.projectPath)}`),
    listModels: () => engineFetch<{ models: string[] }>("/models"),
    upsertRole: ({ key, projectPath, ...body }) =>
      engineFetch<RoleDef>(
        `/crew/roles/${encodeURIComponent(key)}${scopeQuery(projectPath)}`,
        { method: "PUT", body },
      ),
    deleteRole: ({ key, projectPath }) =>
      engineFetch(`/crew/roles/${encodeURIComponent(key)}${scopeQuery(projectPath)}`, {
        method: "DELETE",
      }),
    listProjects: () => engineFetch<{ projects: ProjectSettingsView[] }>("/crew/projects"),
    getProjectSettings: ({ projectPath }) =>
      engineFetch<ProjectSettingsView>(`/crew/projects/settings${scopeQuery(projectPath)}`),
    setProjectSettings: ({ projectPath, maxParallelWorkers }) =>
      engineFetch<ProjectSettingsView>("/crew/projects/settings", {
        method: "PUT",
        body: { projectPath, maxParallelWorkers },
      }),
  });

  // Feature 003: contribute the crew agent tools so spawned crew agents can
  // drive their run, and a one-liner starter.
  registerCrewTools(bb, { baseUrl: base, token: engineToken });

  const crewUsage = [
    "Usage:",
    '  bb postbox crew "<brief>" --repo <path> [--workers N] [--isolation shared|worktree]',
    "              [--model-planner X --model-worker Y --model-reviewer Z]",
    "Starts a self-driving crew: spawns planner/worker/reviewer agents that plan,",
    "work, and review the brief in <path> until done. Watch it in the Postbox panel.",
  ].join("\n");

  bb.cli.register({
    name: "postbox",
    summary: "Postbox crew control",
    commands: [
      {
        name: "crew",
        summary: "Start a self-driving crew from a brief + repo",
        usage: 'bb postbox crew "<brief>" --repo <path> [--workers N] [--isolation shared|worktree]',
      },
    ],
    async run(argv) {
      const [command, ...rest] = argv;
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
        workingContext: { repoPath: repo, isolation },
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
