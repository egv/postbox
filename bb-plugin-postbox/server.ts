import { createOrdinaryConsultationRuntime } from './ordinary-consultation-runtime';
import { validateConsultationConfig } from '../src/domain/consultation';
import { preservingConfigOperation, type ConsultationConfig } from '../specs/031-advisor-council/schemas';
import { registerConsultationTools, runConsultationCli } from './consultation-tools';
import { createOrganizerLifecycle } from "./organizer-lifecycle";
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
import { createEarlyEventWake, registerCrewThreadOrganizer } from "./crew-organizer-sdk";
import { DEFAULT_HIDE_CREW_THREADS, type OrganizationResult, type RunSource } from "./crew-organizer";
import {
  auditCrewCoverage,
  createHistoricalRunSource,
  loadHistoricalCatalog,
  type CrewCoverage,
} from "./crew-organizer-history";
import type { EmbeddedEngine } from "./vendor/engine.mjs";
import { createCoordinationRpc, createEngineFetch } from "./lib/coordination-rpc";
import { isCrewStartReceipt, START_RESPONSE_UNCERTAIN } from "./lib/crew-start-receipt";
// Feature 013: run the engine embedded in this (bb-managed) plugin process by
// default — no separate daemon to start or babysit. The engine is vendored into
// the plugin as a self-contained bundle (`bb plugin install` forbids server
// imports that escape the plugin dir), with `better-sqlite3` kept external and
// resolved from the plugin's own node_modules. Regenerate with
// `npm run build:plugin-engine` (see root package.json) whenever src/ changes.
import { startEmbeddedEngine } from "./vendor/engine.mjs";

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
async function bootEmbeddedEngine(bb: BbPluginApi, consultationHostId: string): Promise<EmbeddedEngine> {
  const dbPath = resolveEmbeddedDbPath(bb);
  // Return the owned resource before any post-await SDK call: disposal may
  // already have started, and the lifecycle must still be able to close it.
  return startEmbeddedEngine(dbPath, async (threadId, text) => {
    await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] });
  }, consultationHostId.trim() && process.env.POSTBOX_SPAWNER !== "none" ? createOrdinaryConsultationRuntime(bb, consultationHostId.trim()) : undefined);
}

/** Result envelope: the raw engine payload, or a typed connection error. */
export type ConnectionErrorCode = "unreachable" | "unauthorized" | "engineError";
export type EngineResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ConnectionErrorCode; message: string; status?: number } };

// Display types the frontend casts engine payloads to (the engine is the
// source of truth and already validated these shapes).
export interface RunSummary {
  id: string;
  title: string;
  state: string;
  createdAt: string;
  counts: { tasks: number; shipped: number; needsHuman: number; failed: number; blocked: number };
}
export interface CrewChangeRecord {
  tenantId: string;
  crewRunId: string;
  kind: "blocker" | "request" | "decision" | "amendment";
  key: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown>;
}
export interface ChangeRequestBody {
  key: string;
  affectedTaskIds: string[];
  scopeRationale: string;
  reason: string;
  references: string[];
  evidence: string[];
  requiresDecision: boolean;
}
export interface ChangeDecisionBody {
  key: string;
  requestId: string;
  expectedRevision: number;
  decision: "authorize" | "decline";
  guidance: string;
  affectedTaskIds: string[];
}
export interface RunDetail {
  id: string;
  title: string;
  state: string;
  createdAt: string;
  summary: Record<string, unknown> | null;
  revision?: number;
  changes?: CrewChangeRecord[];
  requests?: CrewChangeRecord[];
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
    accepted?: boolean;
    awaitingReview?: boolean;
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
  provider?: string;
  reasoningLevel?: string;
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
  provider?: string;
  reasoningLevel?: string;
  label?: string;
  kind?: RoleKind;
  description?: string;
  prompt?: string;
  model?: string | null;
  tags?: string[];
}

/** The parsed shape of a repo's `.postbox/crew.yaml` (feature 010 FR-002). */
export interface CrewFileConfig {
  consultations?: ConsultationConfig;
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

const runIdInput = z.strictObject({ runId: z.string().min(1) });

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
const rolePatchInput = z.strictObject({
  provider: z.string().optional(),
  reasoningLevel: z.string().optional(),
  label: z.string().optional(),
  kind: z.enum(["coordinator", "worker", "reviewer"]).optional(),
  description: z.string().optional(),
  prompt: z.string().optional(),
  model: z.union([z.string(), z.null()]).optional(),
  tags: z.array(z.string()).optional(),
});
const crewFileConfigInput = z.strictObject({
  consultations: z.custom<ConsultationConfig>(value => { try { validateConsultationConfig(value); return true; } catch { return false; } }, "Invalid consultation config").optional(),
  maxParallelWorkers: z.number().int().min(1).optional(),
  roles: z.record(z.string(), rolePatchInput).optional(),
});

const safeCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const entrySchema = z.strictObject({
  runId: z.string().min(1).max(256),
  memberId: z.string().min(1).max(256),
  threadId: z.string().min(1).max(256),
  outcome: z.enum(["eligible", "updated", "archived", "skipped", "error"]),
  reason: z.string().min(1).max(200),
});
const organizationResultSchema = z.strictObject({
  version: z.literal(1),
  examined: safeCount,
  eligible: safeCount,
  updated: safeCount,
  archived: safeCount,
  skipped: safeCount,
  errors: safeCount,
  entries: z.array(entrySchema).max(100),
  omitted: safeCount,
});
const organizationResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), data: organizationResultSchema }),
  z.strictObject({
    ok: z.literal(false),
    error: z.strictObject({
      code: z.enum(["unreachable", "unauthorized", "engineError"]),
      message: z.string().min(1).max(200),
      status: z.number().int().min(100).max(599).optional(),
    }),
  }),
]);

const coverageSchema = z.strictObject({
  version: z.literal(1),
  scope: z.literal("visible unarchived Postbox-looking threads"),
  candidates: safeCount,
  matched: safeCount,
  unmatched: safeCount,
  entries: z.array(z.strictObject({ id: z.string().min(1).max(256), title: z.string().min(1).max(200) })).max(100),
  omitted: safeCount,
});
const coverageResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), data: coverageSchema }),
  z.strictObject({
    ok: z.literal(false),
    error: z.strictObject({
      code: z.enum(["unreachable", "unauthorized", "engineError"]),
      message: z.string().min(1).max(200),
      status: z.number().int().min(100).max(599).optional(),
    }),
  }),
]);

/** Reload an explicitly imported catalog at the beginning of every operation. */
export function createHostedHistorySource(live: RunSource, catalogPath: string): RunSource {
  let source: RunSource | null = null;
  async function current(): Promise<RunSource> {
    if (!source) {
      source = createHistoricalRunSource(live, await loadHistoricalCatalog(catalogPath));
    }
    return source;
  }
  return {
    async listRuns() {
      source = createHistoricalRunSource(live, await loadHistoricalCatalog(catalogPath));
      return source.listRuns();
    },
    async getRun(id) {
      return (await current()).getRun(id);
    },
    async refreshRun(id) {
      const selected = await current();
      return selected.refreshRun ? selected.refreshRun(id) : selected.getRun(id);
    },
  };
}

export const rpcContract = defineRpcContract({
  auditCrewThreadCoverage: { input: z.null(), output: coverageResponseSchema },
  previewFinishedCrewThreads: { input: z.null(), output: organizationResponseSchema },
  cleanupFinishedCrewThreads: { input: z.null(), output: organizationResponseSchema },
  listRuns: { input: z.null(), output: z.unknown() },
  getRun: { input: runIdInput, output: z.unknown() },
  getActivity: { input: runIdInput, output: z.unknown() },
  pauseRun: { input: runIdInput, output: z.unknown() },
  resumeRun: { input: runIdInput, output: z.unknown() },
  cancelRun: { input: runIdInput, output: z.unknown() },
  retryTask: {
    input: runIdInput.extend({
      taskId: z.string().min(1),
      guidance: z.string().min(1).regex(/\S/),
      description: z.string().min(1).regex(/\S/).optional(),
      key: z.string().min(1).regex(/\S/).optional(),
      expectedRevision: z.number().int().nonnegative().optional(),
    }).refine((value) => (value.key === undefined) === (value.expectedRevision === undefined), "key and expectedRevision must be supplied together"),
    output: z.unknown(),
  },
  steerRun: {
    input: runIdInput.extend({ guidance: z.string().min(1).regex(/\S/).max(4000) }),
    output: z.unknown(),
  },
  requestChange: {
    input: runIdInput.extend({
      key: z.string().min(1),
      affectedTaskIds: z.array(z.string().min(1)).min(1),
      scopeRationale: z.string().min(1).regex(/\S/),
      reason: z.string().min(1).regex(/\S/),
      references: z.array(z.string()),
      evidence: z.array(z.string()),
      requiresDecision: z.boolean(),
    }),
    output: z.unknown(),
  },
  decideChange: {
    input: runIdInput.extend({
      requestId: z.string().min(1),
      key: z.string().min(1),
      expectedRevision: z.number().int().min(0),
      decision: z.enum(["authorize", "decline"]),
      guidance: z.string().min(1).regex(/\S/),
      affectedTaskIds: z.array(z.string().min(1)).min(1),
    }),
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
    organizeCrewThreads: {
      type: "boolean",
      label: "Organize and clean crew threads automatically",
      default: true,
    },
    hideCrewThreads: {
      type: "boolean",
      label: "Hide crew threads from the sidebar",
      default: DEFAULT_HIDE_CREW_THREADS,
    },
    consultationHostId: {
      type: "string",
      label: "Engine host ID for ordinary consultations (blank disables dispatch)",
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
  const lifecycle = createOrganizerLifecycle(settings, (hook) => bb.onDispose(hook));
  const { engineBaseUrl, engineToken, consultationHostId } = await lifecycle.read();

  // Feature 013: by default run the engine embedded in this process (no daemon).
  // A non-blank engineBaseUrl overrides that and points at an external engine
  // (the remote / multi-user path), which can be re-introduced deliberately.
  const override = engineBaseUrl.trim();
  let base: string;
  let embedded: EmbeddedEngine | undefined;
  if (override === "") {
    embedded = await lifecycle.startEngine(() => bootEmbeddedEngine(bb, consultationHostId));
    base = embedded.baseUrl;
    bb.log.info(`postbox embedded engine listening at ${base}`);
  } else {
    base = override.replace(/\/+$/, "");
    bb.log.info(`postbox using external engine at ${base}`);
  }

  const engineListeners = new Set<() => void>();
  const wakeEngine = () => { for (const listener of engineListeners) listener(); };
  const fetchEngine = createEngineFetch(base, engineToken);
  async function engineFetch<T>(path: string, init?: { method?: string; body?: unknown; expectedStatus?: number }): Promise<EngineResult<T>> {
    const result = await fetchEngine<T>(path, init);
    if (result.ok && init?.method && init.method !== "GET") wakeEngine();
    return result;
  }

  class EngineFailure extends Error {
    constructor(readonly failure: { code: ConnectionErrorCode; message: string; status?: number }) {
      super(failure.message);
    }
  }
  async function requireEngine<T>(result: Promise<EngineResult<T>>): Promise<T> {
    const response = await result;
    if (!response.ok) throw new EngineFailure(response.error);
    return response.data;
  }
  const liveRuns: RunSource = {
    listRuns: () => requireEngine(engineFetch<RunSummary[]>("/crew/runs")),
    getRun: (id) => requireEngine(engineFetch<RunDetail>(`/crew/runs/${encodeURIComponent(id)}`)),
  };
  const catalogPath = join(dirname(bb.storage.database().name), "crew-history.json");
  const runs = createHostedHistorySource(liveRuns, catalogPath);
  const organizer = lifecycle.attach((preferences) => registerCrewThreadOrganizer({
    sdk: bb.sdk,
    runs,
    ...preferences,
    subscribeNative(wake) {
      let enabled = true;
      const handler = () => {
        if (enabled) wake();
      };
      const early = createEarlyEventWake(handler);
      bb.events.on("thread.created", () => {
        if (enabled) {
          handler();
          early.schedule();
        }
      });
      for (const event of [
        "thread.active",
        "thread.idle",
        "thread.failed",
        "thread.archived",
        "thread.unarchived",
        "thread.deleted",
        "experimental_thread.events",
        "experimental_thread.parentChanged",
        "interaction.pending",
        "message.queued",
        "message.dispatched",
        "message.cancelled",
      ] as const)
        bb.events.on(event, handler);
      return () => {
        enabled = false;
        early.dispose();
      };
    },
    subscribeEngine(wake) {
      engineListeners.add(wake);
      const off = embedded?.onActivity(wake);
      return () => {
        engineListeners.delete(wake);
        off?.();
      };
    },
    logError: (message) => bb.log.error(message),
  }));
  async function organizationCall(work: () => Promise<OrganizationResult>): Promise<EngineResult<OrganizationResult>> {
    try {
      return { ok: true, data: await work() };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof EngineFailure
            ? error.failure
            : { code: "engineError", message: "Unable to organize crew threads" },
      };
    }
  }

  bb.rpc.register(rpcContract, {
    auditCrewThreadCoverage: async (): Promise<EngineResult<CrewCoverage>> => {
      try {
        const rows = [];
        for (let offset = 0; ; offset += 100) {
          const page = await bb.sdk.threads.list({
            archived: false,
            includeHidden: false,
            limit: 100,
            offset,
          });
          rows.push(...page);
          if (page.length < 100) break;
          if (offset >= 100000) throw new Error("Thread inventory too large");
        }
        return {
          ok: true,
          data: await auditCrewCoverage(createHostedHistorySource(liveRuns, catalogPath), rows),
        };
      } catch (error) {
        return {
          ok: false,
          error:
            error instanceof EngineFailure
              ? error.failure
              : { code: "engineError", message: "Unable to audit crew thread coverage" },
        };
      }
    },
    previewFinishedCrewThreads: () => organizationCall(organizer.previewCleanup),
    cleanupFinishedCrewThreads: () => organizationCall(organizer.cleanup),
    listRuns: () => engineFetch<RunSummary[]>("/crew/runs"),
    getRun: ({ runId }) => engineFetch<RunDetail>(`/crew/runs/${encodeURIComponent(runId)}`),
    getActivity: ({ runId }) => engineFetch<ActivityItem[]>(`/crew/runs/${encodeURIComponent(runId)}/activity`),
    pauseRun: ({ runId }) => engineFetch(`/crew/runs/${encodeURIComponent(runId)}/pause`, { method: "POST" }),
    resumeRun: ({ runId }) => engineFetch(`/crew/runs/${encodeURIComponent(runId)}/resume`, { method: "POST" }),
    retryTask: ({ runId, taskId, ...body }) =>
      engineFetch(`/crew/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/retry`, {
        method: "POST",
        body,
      }),
    cancelRun: ({ runId }) => engineFetch(`/crew/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }),
    steerRun: ({ runId, guidance }) =>
      engineFetch(`/crew/runs/${encodeURIComponent(runId)}/guidance`, {
        method: "POST",
        body: { guidance },
      }),
    ...createCoordinationRpc(engineFetch),
    listRoles: () => engineFetch<{ roles: RoleDef[] }>("/crew/roles"),
    listModels: () => engineFetch<{ models: string[] }>("/models"),
    upsertRole: ({ key, ...body }) =>
      engineFetch<RoleDef>(`/crew/roles/${encodeURIComponent(key)}`, { method: "PUT", body }),
    deleteRole: ({ key }) => engineFetch(`/crew/roles/${encodeURIComponent(key)}`, { method: "DELETE" }),
    getProjectConfig: ({ repoPath }) =>
      engineFetch<ProjectConfigView>(`/crew/projects/config?repoPath=${encodeURIComponent(repoPath)}`),
    setProjectConfig: ({ repoPath, config }) =>
      engineFetch<ProjectConfigView>(preservingConfigOperation.path, {
        method: "POST",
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
  registerCrewTools(bb, {
    baseUrl: base, token: engineToken, onMutation: wakeEngine,
    issueSupervisorProof: embedded?.issueSupervisorProof,
  });

  registerConsultationTools(bb, { baseUrl: base, token: engineToken, ordinaryAvailable: Boolean(embedded && consultationHostId.trim() && process.env.POSTBOX_SPAWNER !== "none") });

  const crewUsage = [
    "Usage:",
    '  bb postbox crew "<brief>" --repo <path> [--project <id>] [--workers N] [--isolation shared|worktree]',
    "              [--model-planner X --model-worker Y --model-reviewer Z]",
    "              [--supervision auto|off] (CLI cannot provide required supervision)",
    "--project is usually auto-resolved from --repo; pass it for a worktree whose",
    "path is not a registered project source (see `bb project list`).",
    "Starts a self-driving crew: spawns planner/worker/reviewer agents that plan,",
    "work, and review the brief in <path> until done. Watch it in the Postbox panel.",
  ].join("\n");

  bb.cli.register({
    name: "postbox",
    summary: "Postbox crew control",
    commands: [
      { name: "consultation", summary: "Prepare and run ordinary Advisor/Council consultations", usage: "bb postbox consultation <prepare|get|cancel|start|progress|challenge|finish|stop|reconcile> <JSON object> --actor <local-actor>" },
      {
        name: "crew",
        summary: "Start a self-driving crew from a brief + repo",
        usage:
          'bb postbox crew "<brief>" --repo <path> [--workers N] [--isolation shared|worktree]',
      },
    ],
    async run(argv, ctx) {
      const [command, ...rest] = argv;
      if (command === "consultation") return runConsultationCli(rest, { baseUrl: base, token: engineToken }, ctx.signal);
      if (command !== "crew") return { exitCode: 0, stdout: crewUsage };

      const flag = (name: string): string | undefined => {
        const i = rest.indexOf(name);
        return i >= 0 && i + 1 < rest.length ? rest[i + 1] : undefined;
      };
      const positional = rest.filter(
        (a, i) => !a.startsWith("--") && !rest[i - 1]?.startsWith("--"),
      );
      const brief = positional.join(" ").trim();
      const repo = flag("--repo");
      if (brief === "" || repo === undefined || repo.trim() === "") {
        return { exitCode: 1, stderr: `A brief and --repo are required.\n\n${crewUsage}` };
      }
      const supervision = rest.includes("--supervision") ? flag("--supervision") : "auto";
      if (supervision === "required") {
        return { exitCode: 1, stderr: "FORBIDDEN: required supervision needs the embedded native agent tool." };
      }
      if (supervision !== "auto" && supervision !== "off") {
        return { exitCode: 1, stderr: "INVALID_BODY: --supervision must be auto, required, or off." };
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
        supervision,
        workingContext: { repoPath: repo, isolation, ...(bbProject ? { bbProject } : {}) },
        config: {
          mode: "autonomous",
          workerConcurrency: Number.isFinite(workers) ? workers : 2,
          ...(Object.keys(models).length ? { models } : {}),
        },
      };
      const res = await engineFetch<unknown>("/crew/runs", { method: "POST", body, expectedStatus: 201 });
      if (!res.ok) {
        return { exitCode: 1, stderr: (res.error.code === "unreachable" || (res.error.status !== undefined && res.error.status >= 200 && res.error.status < 300))
          ? START_RESPONSE_UNCERTAIN : `Could not start the crew: ${res.error.message}` };
      }
      if (!isCrewStartReceipt(res.data, false)) return { exitCode: 1, stderr: START_RESPONSE_UNCERTAIN };
      const runId = res.data.id;
      const link = `the Postbox panel → Crew runs → ${runId}`;
      return {
        exitCode: 0,
        stdout: `Started crew run ${runId}. supervision=unbound (${supervision === "off" ? "supervision_off" : "CLI context is unattested"}). Watch it in ${link}.`,
      };
    },
  });

  bb.onDispose(() => bb.log.info("postbox panel disposed"));
}
