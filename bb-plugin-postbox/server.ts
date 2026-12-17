import { createOrdinaryConsultationRuntime } from './ordinary-consultation-runtime';
import { httpStatusForCode, validateConsultationConfig, preservingConfigOperation } from './vendor/plugin-contracts.mjs';
import type { CrewBoardResponse, CrewHistoryResponse, CrewStatsResponse, MissionControlResponse } from '../src/contracts/mission-control';
import type { Task } from '../src/domain/types';
import type { UiScopedApprovalInput } from '../src/services/crew';
import { listProjectSpecsFromRepo } from './lib/project-specs';
import type { ConsultationConfig } from '../specs/031-advisor-council/schemas';
import { createRequire } from 'node:module';
import { registerConsultationTools, runConsultationCli } from './consultation-tools';
import { createEngineService, engineIsCurrent, ENGINE_NOT_READY, readUntilAbort, type EngineSettings } from './lib/engine-service';
import { reconcileEmbeddedHostLineage } from './lib/host-lineage';
import { createMemberMonitor } from './lib/member-monitor';
import { consultationSdkReads } from './consultation-sdk-reads';
import { identityInput, identityOutput, identityResult } from './lib/runtime-identity';
import { decisionUsage, workerDecisionRequest } from './lib/worker-decision';
import { reopenUsage, reviewReopenRequest } from './lib/review-reopen';
import { createStorageWorkspaceResolver, createStorageHostResolver } from "./storage-adapter";
// bb-plugin-postbox — backend entry.
//
// This is a thin, credential-holding proxy in front of the Postbox engine
// (feature 001). The frontend (app.tsx) calls ONLY these RPC methods; this
// server is the sole holder of the engine base URL and (multi mode) the bearer
// token, which it injects server-side. The token is never returned to the
// client (SC-005). Every method returns a typed EngineResult so the panel can
// render explicit connected / unreachable / unauthorized states (FR-013).
import { dirname, isAbsolute, join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { defineRpcContract, type BbPluginApi, type ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { registerCrewTools } from "./crew-tools";
import { createNativeAdapter } from "./crew-organizer-sdk";
import { createCrewOrganizer, DEFAULT_HIDE_CREW_THREADS, type OrganizationResult, type RunSource } from "./crew-organizer";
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
import { mergeCrewConfig, startEmbeddedEngine, validateCrewFileConfig } from "./vendor/engine.mjs";
import { isDeepStrictEqual } from 'node:util';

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
async function bootEmbeddedEngine(bb: BbPluginApi, settings: EngineSettings, signal: AbortSignal, monitor: ReturnType<typeof createMemberMonitor>): Promise<EmbeddedEngine> {
  const dbPath = resolveEmbeddedDbPath(bb);
  const host = settings.consultationHostId.trim();
  // BB's path installer preserves this source module URL, but redirects bare
  // bundled better-sqlite3 imports to BB's private dependency. Resolve and use
  // the plugin's locked version when opening the embedded engine DB instead.
  const requireFromPlugin = createRequire(import.meta.url);
  const manifestPath = requireFromPlugin.resolve('better-sqlite3/package.json');
  if (requireFromPlugin(manifestPath).version !== '12.11.1')
    throw new Error('Postbox requires the locked better-sqlite3 12.11.1 runtime');
  const sqliteRoot = dirname(manifestPath);
  const Database: typeof import('better-sqlite3') = requireFromPlugin(join(sqliteRoot, 'lib/index.js'));
  const nativeBinding = join(sqliteRoot, 'build/Release/better_sqlite3.node');
  const engine = await startEmbeddedEngine(dbPath, async (threadId, text) => {
    signal.throwIfAborted();
    await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", text, mentions: [] }] });
  }, host && process.env.POSTBOX_SPAWNER !== "none" ? createOrdinaryConsultationRuntime(bb, host, signal) : undefined,
  { memberLimit: settings.globalMemberLimit, deferActivation: true, signal,
    watchMembers: health => monitor(health, signal),
    openDatabase: path => new Database(path, { nativeBinding }),
    storageOptions: {
      resolveWorkspace: createStorageWorkspaceResolver(bb.sdk),
      resolveHost: createStorageHostResolver(bb.sdk),
      protectedRoots: [dirname(bb.storage.database().name)],
    },
  });
  if (engine.needsHostLineageReconciliation?.()) {
    try {
      await reconcileEmbeddedHostLineage(bb.sdk, engine, signal);
    } catch (error) {
      if (signal.aborted) {
        await engine.dispose();
        throw error;
      }
      bb.log.warn(`postbox deferred host lineage reconciliation: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return engine;
}

/** Result envelope: the raw engine payload, or a typed connection error. */
export type ConnectionErrorCode = "unreachable" | "unauthorized" | "engineError" | "engineNotReady" | "engineResponseUncertain";
export type EngineResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ConnectionErrorCode; message: string; status?: number } };

// Display types the frontend casts engine payloads to (the engine is the
// source of truth and already validated these shapes).
interface InputStatus {
  binding: "unbound" | "original" | "adopted";
  phase: string;
  inputCounts: { waitingOwner: number; waitingMemberAck: number; acknowledgedHeld: number; needsOperator: number };
  diagnoses: Array<{ cause: string; nextAction: string }>;
}

export interface RunSummary {
  inputSupervision?: InputStatus;
  id: string;
  title: string;
  state: string;
  createdAt: string;
  updatedAt?: string;
  ownerNeeded?: boolean;
  acknowledged?: boolean;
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
  inputSupervision?: InputStatus;
  id: string;
  title: string;
  state: string;
  createdAt: string;
  summary: Record<string, unknown> | null;
  revision?: number;
  changes?: CrewChangeRecord[];
  requests?: CrewChangeRecord[];
  reviewRecoveries?: Array<{ reviewId: string; taskId: string; attempt: number; feedback: string; status: string }>;
  members: Array<{
    id: string;
    role: string;
    state: string;
    bbThreadId: string | null;
    host?: string | null;
    environmentId?: string | null;
    currentActivity: string | null;
  }>;
  tasks: Array<{
    id: string;
    description: string;
    dependsOn: string[];
    role?: string;
    host?: string;
    workerHost?: string;
    workerEnvironmentId?: string;
    state: string;
    claimedBy: string | null;
    attempt: number;
    accepted?: boolean;
    awaitingReview?: boolean;
    workerFailureProof?: string;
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
  host?: string;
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
  host?: string;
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
  /** Included only for a project editor load. */
  globalRoles?: RoleDef[];
}

const runIdInput = z.strictObject({ runId: z.string().min(1) });
const projectIdInput = z.strictObject({ bbProject: z.string().min(1).max(200) });
const launchProjectInput = projectIdInput.extend({ repoPath: z.string().min(1).max(4096) });
const approvalInput = runIdInput.extend({
  taskId: z.string().min(1).max(200),
  expectedRevision: z.number().int().nonnegative(),
  approvedScope: z.string().trim().min(1).max(2000),
  key: z.string().min(1).max(200).regex(/\S/).optional(),
});
const missionControlProject = z.strictObject({ projectPath: z.string().min(1).max(4096).optional() });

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
  host: z.union([z.string(), z.null()]).optional(),
});

// Feature 010 (FR-003): the per-project crew config written to the repo's
// `.postbox/crew.yaml`. Every role field is an optional patch over the matching
// global role; the engine re-validates tokens/kinds, so the schema stays
// permissive. `maxParallelWorkers` omitted = use the global default.
const rolePatchInput = z.strictObject({
  provider: z.string().optional(),
  reasoningLevel: z.string().optional(),
  host: z.string().optional(),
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
const connectionErrorCodeSchema = z.enum(["unreachable", "unauthorized", "engineError", "engineNotReady", "engineResponseUncertain"]);
const organizationResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), data: organizationResultSchema }),
  z.strictObject({
    ok: z.literal(false),
    error: z.strictObject({
      code: connectionErrorCodeSchema,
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
      code: connectionErrorCodeSchema,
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
  storageStatus: { input: z.null(), output: z.unknown() },
  storageInventory: { input: z.null(), output: z.unknown() },
  storagePreview: { input: z.null(), output: z.unknown() },
  storageCleanup: { input: z.null(), output: z.unknown() },
  storageAcquire: { input: z.object({ runId: z.string().min(1).max(200), memberId: z.string().min(1).max(200).optional(), kind: z.literal("go-build-cache"), key: z.string().min(1).max(200), expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict(), output: z.unknown() },
  storageReconcile: { input: z.object({ poolId: z.string().min(1).max(200), key: z.string().min(1).max(200), expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict(), output: z.unknown() },
  storageRelease: { input: z.object({ leaseId: z.string().min(1).max(200), key: z.string().min(1).max(200), expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict(), output: z.unknown() },
  storagePin: { input: z.object({ poolId: z.string().min(1).max(200), runId: z.string().min(1).max(200), reference: z.string().min(1).max(2000), reason: z.string().min(1).max(2000), key: z.string().min(1).max(200), expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict(), output: z.unknown() },
  auditCrewThreadCoverage: { input: z.null(), output: coverageResponseSchema },
  previewFinishedCrewThreads: { input: z.null(), output: organizationResponseSchema },
  cleanupFinishedCrewThreads: { input: z.null(), output: organizationResponseSchema },
  getGlobalMemberLimit: { input: z.null(), output: z.unknown() },
  getRuntimeIdentity: { input: identityInput, output: identityOutput },
  listRuns: { input: z.null(), output: z.unknown() },
  getMissionControlNow: {
    input: missionControlProject.extend({ recentHours: z.number().int().min(1).max(720).optional() }), output: z.unknown(),
  },
  listHistoryRuns: {
    input: missionControlProject.extend({
      recentHours: z.number().int().min(1).max(720).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().min(1).max(256).optional(),
    }),
    output: z.unknown(),
  },
  getCrewStats: { input: missionControlProject, output: z.unknown() },
  getRunBoard: { input: runIdInput, output: z.unknown() },
  reopenReviewFromUi: { input: approvalInput.extend({ parkedAttempt: z.number().int().nonnegative() }), output: z.unknown() },
  resolveWorkerDecisionFromUi: { input: approvalInput.extend({ failureEventId: z.string().min(1).max(200).regex(/\S/) }), output: z.unknown() },
  getLaunchProject: { input: projectIdInput, output: z.unknown() },
  listProjectSpecs: { input: launchProjectInput, output: z.unknown() },
  startCrewFromUi: {
    input: launchProjectInput.extend({
      brief: z.string().trim().min(1),
      isolation: z.enum(['shared', 'worktree']),
      workerConcurrency: z.number().int().min(1).max(10).optional(),
    }),
    output: z.unknown(),
  },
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
      autoResume: z.boolean().optional(),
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
  // The preserving POST writes the file (an uncommitted change the operator commits).
  getProjectConfig: {
    input: z.object({ repoPath: z.string().min(1), withRoleBaseline: z.boolean().optional() }),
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
    globalMemberLimit: {
      type: "number", label: "Maximum active and spawning crew members (0 = environment default)", default: 0,
      experimental_schema: z.number().int().min(0).max(256),
    },
    workerDecisionApproval: { type: 'string', label: 'Exact operator grant for a worker refusal', default: '' },
    reviewReopenApproval: { type: 'string', label: 'Exact operator grant for reopening a review', default: '' },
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
  const monitor = createMemberMonitor(bb);
  const service = createEngineService(settings, (snapshot, signal) => bootEmbeddedEngine(bb, snapshot, signal, monitor),
    () => join(dirname(bb.storage.database().name), "crew-history.json"), message => bb.log.warn(message));
  bb.background.service('engine', { start: service.start });
  const { getConnection } = service;
  const sdkReads = consultationSdkReads(bb);
  const notReady = (): EngineResult<never> => ({ ok: false, error: { code: 'engineNotReady', message: ENGINE_NOT_READY } });
  function engineFetch<T>(path: string, init?: { method?: string; body?: unknown; expectedStatus?: number; signal?: AbortSignal }): Promise<EngineResult<T>> {
    const conn = getConnection(init?.signal);
    if (!conn) return Promise.resolve(notReady());
    return createEngineFetch(conn.baseUrl, conn.token, conn)<T>(path, init);
  }

  const startUncertain = (): EngineResult<never> => ({ ok: false, error: { code: 'engineResponseUncertain', message: START_RESPONSE_UNCERTAIN } });
  // engineNotReady from a POST helper means it never invoked fetch. All other
  // outcomes on an invalidated connection are uncertain, not retryable.
  const startResultIsStale = (conn: NonNullable<ReturnType<typeof getConnection>>, result: EngineResult<unknown>) =>
    (result.ok || result.error.code !== 'engineNotReady') && !engineIsCurrent(conn);

  function uiDenied(message: string): EngineResult<never> {
    return { ok: false, error: { code: 'engineError', message, status: 403 } };
  }

  async function projectSource(bbProject: string, ctx: ExperimentalPluginRpcHandlerContext) {
    if (ctx.experimental_caller.kind !== 'client') return null;
    try {
      const [project, system] = await Promise.all([
        bb.sdk.projects.get({ projectId: bbProject, signal: ctx.experimental_signal }),
        bb.sdk.system.config(),
      ]);
      ctx.experimental_signal.throwIfAborted();
      if (project.id !== bbProject) return null;
      const localSources = project.sources.filter(
        (source) =>
          source.projectId === bbProject &&
          source.type === 'local_path' &&
          isAbsolute(source.path),
      );
      const primarySources = system.primaryHostId
        ? localSources.filter((source) => source.hostId === system.primaryHostId)
        : [];
      const source =
        primarySources.find(({ isDefault }) => isDefault) ??
        primarySources[0] ??
        localSources.find(({ isDefault }) => isDefault) ??
        localSources[0];
      if (!source) return null;
      const defaultHost =
        source.hostId && system.primaryHostId && source.hostId !== system.primaryHostId
          ? source.hostId
          : undefined;
      return {
        bbProject,
        repoPath: resolve(source.path),
        name: project.name,
        ...(defaultHost ? { defaultHost } : {}),
      };
    } catch {
      return null;
    }
  }

  async function uiApproval(input: UiScopedApprovalInput, ctx: ExperimentalPluginRpcHandlerContext): Promise<EngineResult<Task>> {
    if (ctx.experimental_caller.kind !== 'client') return uiDenied('Scoped approval requires an operator session.');
    const conn = getConnection(ctx.experimental_signal);
    if (!conn) return notReady();
    if (!conn.embedded) return uiDenied('Scoped approval requires the embedded engine.');
    if (!engineIsCurrent(conn)) return notReady();
    const uncertain = (): EngineResult<never> => ({ ok: false, error: { code: 'engineResponseUncertain', message: 'Approval outcome unavailable. Refresh the run before retrying.' } });
    try {
      const data = await conn.embedded.continueUiApproval({ tenantId: 'default', actorId: 'postbox-panel' }, input);
      return engineIsCurrent(conn) ? { ok: true, data } : uncertain();
    } catch (error) {
      if (!engineIsCurrent(conn)) return uncertain();
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(httpStatusForCode, error.code)) {
        const status = httpStatusForCode[error.code as keyof typeof httpStatusForCode];
        if (status < 500) return { ok: false, error: { code: 'engineError', message: error.message, status } };
      }
      return uncertain();
    }
  }

  async function startWithReceipt(conn: NonNullable<ReturnType<typeof getConnection>>, path: string, body: unknown) {
    const response = await createEngineFetch(conn.baseUrl, conn.token, conn)<unknown>(path, {
      method: 'POST', expectedStatus: 201, body,
    });
    if (startResultIsStale(conn, response)) return startUncertain();
    if (response.ok) return isCrewStartReceipt(response.data, false) ? { ok: true as const, data: response.data } : startUncertain();
    const { code, status } = response.error;
    return code === 'engineResponseUncertain' || code === 'unreachable' || (status !== undefined && status >= 200 && status < 300)
      ? startUncertain() : response;
  }

  function missionQuery(
    path: string,
    query: { projectPath?: string; recentHours?: number; limit?: number; cursor?: string },
  ) {
    const params = new URLSearchParams();
    if (query.projectPath) params.set('projectPath', query.projectPath);
    if (query.recentHours !== undefined) params.set('recentHours', String(query.recentHours));
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.cursor) params.set('cursor', query.cursor);
    return params.size ? `${path}?${params}` : path;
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
  function history(conn: NonNullable<ReturnType<typeof getConnection>>): RunSource {
    const fetch = createEngineFetch(conn.baseUrl, conn.token, conn);
    return createHostedHistorySource({
      listRuns: () => requireEngine(fetch<RunSummary[]>("/crew/runs")),
      getRun: (id) => requireEngine(fetch<RunDetail>(`/crew/runs/${encodeURIComponent(id)}`)),
    }, conn.catalogPath);
  }
  async function organizerRead<T>(
    conn: NonNullable<ReturnType<typeof getConnection>>,
    work: () => Promise<T>,
    message: string,
  ): Promise<EngineResult<T>> {
    try {
      const data = await work();
      return engineIsCurrent(conn) ? { ok: true, data } : notReady();
    } catch (error) {
      if (!engineIsCurrent(conn)) return notReady();
      return { ok: false, error: error instanceof EngineFailure ? error.failure : { code: 'engineError', message } };
    }
  }

  bb.rpc.register(rpcContract, {
    getRuntimeIdentity: ({ nonce }, ctx) => identityResult(getConnection(ctx?.experimental_signal)?.identity, nonce),
    getGlobalMemberLimit: (_input, ctx) => {
      const conn = getConnection(ctx?.experimental_signal);
      if (!conn) return notReady();
      return conn.embedded ? { ok: true, data: { limit: conn.embedded.getGlobalMemberLimit() } }
        : { ok: false, error: { code: 'engineError', message: 'Requires the embedded engine' } };
    },
    storageStatus: (_input, ctx) => engineFetch("/storage/status", { signal: ctx?.experimental_signal }),
    storageInventory: (_input, ctx) => engineFetch("/storage/inventory", { signal: ctx?.experimental_signal }),
    storagePreview: (_input, ctx) => engineFetch("/storage/preview", { method: "POST", body: {}, signal: ctx?.experimental_signal }),
    storageCleanup: (_input, ctx) => engineFetch("/storage/cleanup", { method: "POST", body: {}, signal: ctx?.experimental_signal }),
    storageAcquire: (input, ctx) => engineFetch("/storage/acquire", { method: "POST", body: input, signal: ctx?.experimental_signal }),
    storageReconcile: (input, ctx) => engineFetch("/storage/reconcile", { method: "POST", body: input, signal: ctx?.experimental_signal }),
    storageRelease: (input, ctx) => engineFetch("/storage/release", { method: "POST", body: input, signal: ctx?.experimental_signal }),
    storagePin: (input, ctx) => engineFetch("/storage/pin", { method: "POST", body: input, signal: ctx?.experimental_signal }),
    auditCrewThreadCoverage: (_input, ctx) => {
      const conn = getConnection(ctx?.experimental_signal);
      if (!conn) return notReady();
      return organizerRead<CrewCoverage>(conn, async () => {
        const rows = [];
        for (let offset = 0; ; offset += 100) {
          const page = await bb.sdk.threads.list({
            archived: false,
            includeHidden: false,
            limit: 100,
            offset,
            signal: conn.signal,
          });
          conn.assertCurrent();
          rows.push(...page);
          if (page.length < 100) break;
          if (offset >= 100000) throw new Error("Thread inventory too large");
        }
        return auditCrewCoverage(history(conn), rows);
      }, 'Unable to audit crew thread coverage');
    },
    previewFinishedCrewThreads: (_input, ctx) => {
      const conn = getConnection(ctx?.experimental_signal);
      if (!conn) return notReady();
      return organizerRead(conn, async () => {
        const native = createNativeAdapter(bb.sdk, conn);
        const preview = await native.withThreadListCache(() =>
          createCrewOrganizer(history(conn), native).previewCleanup(),
        );
        conn.assertCurrent();
        return preview;
      }, 'Unable to preview finished crew threads');
    },
    cleanupFinishedCrewThreads: (): EngineResult<OrganizationResult> => ({ ok: false, error: { code: 'engineError', message: 'Crew cleanup is owned by the Postbox organizer companion.' } }),
    listRuns: (_input, ctx) => engineFetch<RunSummary[]>("/crew/runs", { signal: ctx?.experimental_signal }),
    getMissionControlNow: (query, ctx) => engineFetch<MissionControlResponse>(missionQuery('/crew/now', query), { signal: ctx.experimental_signal }),
    listHistoryRuns: (query, ctx) => engineFetch<CrewHistoryResponse>(missionQuery('/crew/history', query), { signal: ctx.experimental_signal }),
    getCrewStats: (query, ctx) => engineFetch<CrewStatsResponse>(missionQuery('/crew/stats', query), { signal: ctx.experimental_signal }),
    getRunBoard: ({ runId }, ctx) => engineFetch<CrewBoardResponse>(`/crew/runs/${encodeURIComponent(runId)}/board`, { signal: ctx.experimental_signal }),
    reopenReviewFromUi: uiApproval,
    resolveWorkerDecisionFromUi: uiApproval,
    getLaunchProject: async ({ bbProject }, ctx) => {
      const project = await projectSource(bbProject, ctx);
      return project ? { ok: true, data: project } : uiDenied('This BB project has no local repository source.');
    },
    listProjectSpecs: async ({ bbProject, repoPath }, ctx) => {
      const conn = getConnection(ctx.experimental_signal);
      if (!conn) return notReady();
      const project = await projectSource(bbProject, ctx);
      if (!engineIsCurrent(conn)) return notReady();
      if (!project || project.repoPath !== repoPath) return uiDenied('The repository does not match the active BB project source.');
      const fetch = createEngineFetch(conn.baseUrl, conn.token, conn);
      const [specs, registry] = await Promise.all([
        listProjectSpecsFromRepo(project.repoPath),
        fetch<Array<{ id: string; title: string; territory: string[] }>>(`/crew/projects/registry?repoPath=${encodeURIComponent(project.repoPath)}`),
      ]);
      if (!engineIsCurrent(conn)) return notReady();
      if (!registry.ok) return registry;
      return {
        ok: true,
        data: { ...specs, territoryOverlaps: registry.data
          .filter(({ territory }) => territory.length > 0)
          .map(({ id, title, territory }) => ({ runId: id, title, paths: territory })) },
      };
    },
    startCrewFromUi: async ({ bbProject, repoPath, brief, isolation, workerConcurrency }, ctx) => {
      const conn = getConnection(ctx.experimental_signal);
      if (!conn) return notReady();
      const project = await projectSource(bbProject, ctx);
      if (!engineIsCurrent(conn)) return notReady();
      if (!project || project.repoPath !== repoPath) return uiDenied('The repository does not match the active BB project source.');
      return startWithReceipt(conn, '/crew/runs', {
        brief,
        workingContext: {
          repoPath,
          bbProject,
          isolation,
          ...(project.defaultHost ? { defaultHost: project.defaultHost } : {}),
        },
        ...(workerConcurrency === undefined ? {} : { config: { workerConcurrency } }),
      });
    },
    getRun: ({ runId }, ctx) => engineFetch<RunDetail>(`/crew/runs/${encodeURIComponent(runId)}`, { signal: ctx?.experimental_signal }),
    getActivity: ({ runId }, ctx) => engineFetch<ActivityItem[]>(`/crew/runs/${encodeURIComponent(runId)}/activity`, { signal: ctx?.experimental_signal }),
    pauseRun: ({ runId }, ctx) => engineFetch(`/crew/runs/${encodeURIComponent(runId)}/pause`, { method: "POST", signal: ctx?.experimental_signal }),
    resumeRun: ({ runId }, ctx) => engineFetch(`/crew/runs/${encodeURIComponent(runId)}/resume`, { method: "POST", signal: ctx?.experimental_signal }),
    retryTask: ({ runId, taskId, ...body }, ctx) =>
      engineFetch(`/crew/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/retry`, {
        method: "POST", body, signal: ctx?.experimental_signal,
      }),
    cancelRun: ({ runId }, ctx) => engineFetch(`/crew/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST", signal: ctx?.experimental_signal }),
    steerRun: ({ runId, guidance }, ctx) =>
      engineFetch(`/crew/runs/${encodeURIComponent(runId)}/guidance`, {
        method: "POST", body: { guidance }, signal: ctx?.experimental_signal,
      }),
    ...createCoordinationRpc(engineFetch),
    listRoles: (_input, ctx) => engineFetch<{ roles: RoleDef[] }>("/crew/roles", { signal: ctx?.experimental_signal }),
    listModels: (_input, ctx) => engineFetch<{ models: string[] }>("/models", { signal: ctx?.experimental_signal }),
    upsertRole: ({ key, ...body }, ctx) =>
      engineFetch<RoleDef>(`/crew/roles/${encodeURIComponent(key)}`, { method: "PUT", body, signal: ctx?.experimental_signal }),
    deleteRole: ({ key }, ctx) => engineFetch(`/crew/roles/${encodeURIComponent(key)}`, { method: "DELETE", signal: ctx?.experimental_signal }),
    getProjectConfig: async ({ repoPath, withRoleBaseline }, ctx): Promise<EngineResult<ProjectConfigView>> => {
      const path = `/crew/projects/config?repoPath=${encodeURIComponent(repoPath)}${withRoleBaseline ? '&withRoleBaseline=1' : ''}`;
      if (!withRoleBaseline) return engineFetch<ProjectConfigView>(path, { signal: ctx?.experimental_signal });
      const conn = getConnection(ctx?.experimental_signal);
      if (!conn) return notReady();
      const fetch = createEngineFetch(conn.baseUrl, conn.token, conn);
      const project = await fetch<ProjectConfigView>(path);
      try { conn.assertCurrent(); } catch { return notReady(); }
      if (!project.ok || Array.isArray(project.data?.globalRoles)) return project;
      const inconsistent = (): EngineResult<never> => ({ ok: false, error: {
        code: 'engineError', message: 'Could not confirm a consistent project role baseline. Retry settings before saving.',
      } });
      if (conn.embedded || !project.data?.config) return inconsistent();
      // A prior external engine may ignore the opt-in flag. It may supply
      // a safe baseline only if reapplying the raw file produces exactly the
      // effective roster already returned, using the engine's own merge rules.
      const baseline = await fetch<{ roles: RoleDef[] }>("/crew/roles");
      try { conn.assertCurrent(); } catch { return notReady(); }
      if (!baseline.ok) return baseline;
      if (!Array.isArray(baseline.data?.roles)) return inconsistent();
      try {
        const { roles } = mergeCrewConfig(baseline.data.roles, validateCrewFileConfig(project.data.config));
        const wireRoles: unknown = JSON.parse(JSON.stringify(roles));
        if (isDeepStrictEqual(wireRoles, project.data.roles))
          return { ok: true, data: { ...project.data, globalRoles: baseline.data.roles } };
      } catch { /* malformed or incompatible legacy projection */ }
      return inconsistent();
    },
    setProjectConfig: ({ repoPath, config }, ctx) =>
      engineFetch<ProjectConfigView>(preservingConfigOperation.path, {
        method: "POST", body: { repoPath, config }, signal: ctx?.experimental_signal,
      }),
    startCrewFromThread: async ({ threadId, brief, workers, isolation }, ctx) => {
      const conn = getConnection(ctx?.experimental_signal);
      if (!conn) return notReady();
      return startWithReceipt(conn, '/crew/runs/from-thread', {
        threadId,
        brief,
        ...(workers ? { workers } : {}),
        ...(isolation ? { isolation } : {}),
      });
    },
  });

  // Feature 003: contribute the crew agent tools so spawned crew agents can
  // drive their run, and a one-liner starter.
  registerCrewTools(bb, getConnection);
  registerConsultationTools(bb, getConnection);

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
      { name: 'resolve-decision', summary: 'Continue an approved first worker refusal', usage: decisionUsage },
      { name: 'reopen-review', summary: 'Continue an approved parked review', usage: reopenUsage },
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
      if (command === "consultation") {
        const conn = getConnection(ctx.signal);
        return conn ? runConsultationCli(rest, conn, conn.signal) : { exitCode: 1, stderr: JSON.stringify({ code: 'ENGINE_NOT_READY', message: ENGINE_NOT_READY }) };
      }
      if (command === 'resolve-decision' || command === 'reopen-review') {
        const conn = getConnection(ctx.signal);
        if (!conn) return { exitCode: 1, stderr: `ENGINE_NOT_READY: ${ENGINE_NOT_READY}` };
        if (!conn.embedded) return { exitCode: 1, stderr: 'An available embedded Postbox engine is required.' };
        const parse = command === 'resolve-decision' ? workerDecisionRequest : reviewReopenRequest;
        const field = command === 'resolve-decision' ? 'workerDecisionApproval' : 'reviewReopenApproval';
        let invoked = false;
        try {
          const stamp = conn.settingsStamp();
          const initial = await readUntilAbort(settings.get(), conn.signal);
          conn.assertCurrent();
          if (conn.settingsStamp() !== stamp) throw new Error('Approval settings changed');
          const request = parse(rest, ctx, initial[field]);
          const thread = await sdkReads.bounded(conn.signal, signal => bb.sdk.threads.get({ threadId: request.threadId, signal }));
          conn.assertCurrent();
          if (thread.id !== request.threadId || thread.projectId !== request.projectId) throw new Error('Thread readback does not match');
          const latest = await readUntilAbort(settings.get(), conn.signal);
          conn.assertCurrent();
          if (conn.settingsStamp() !== stamp || latest[field] !== initial[field]) throw new Error('Approval settings changed');
          // No await between the final epoch/grant check and the engine transaction.
          invoked = true;
          const disposition = conn.embedded.continueApproval(request);
          return { exitCode: 0, stdout: disposition === 'alreadyConsumed'
            ? 'Approval already consumed. Inspect activity and task state for the recorded disposition.'
            : 'Approval recorded. Inspect activity and task state; no claim or wake is confirmed.' };
        } catch {
          if (!invoked && !engineIsCurrent(conn)) return { exitCode: 1, stderr: `ENGINE_NOT_READY: ${ENGINE_NOT_READY}` };
          return { exitCode: 1, stderr: 'Postbox could not confirm this approval. Inspect the exact grant, run activity and task state before retrying.' };
        }
      }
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
      const conn = getConnection(ctx.signal);
      if (!conn) return { exitCode: 1, stderr: `ENGINE_NOT_READY: ${ENGINE_NOT_READY}` };
      const res = await createEngineFetch(conn.baseUrl, conn.token, conn)<unknown>("/crew/runs", { method: "POST", body, expectedStatus: 201 });
      if (startResultIsStale(conn, res)) return { exitCode: 1, stderr: START_RESPONSE_UNCERTAIN };
      if (!res.ok) {
        if (res.error.code === "unreachable" || res.error.code === 'engineResponseUncertain' || (res.error.status !== undefined && res.error.status >= 200 && res.error.status < 300))
          return { exitCode: 1, stderr: START_RESPONSE_UNCERTAIN };
        return { exitCode: 1, stderr: res.error.code === 'engineNotReady'
          ? `ENGINE_NOT_READY: ${res.error.message}` : `Could not start the crew: ${res.error.message}` };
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
