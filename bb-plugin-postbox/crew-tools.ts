// Feature 003 — the crew agent tools.
//
// Registered via bb.agents.registerTool so any spawned crew agent can drive its
// run. Each tool resolves the CALLING THREAD (ctx.threadId) → its crew member
// (engine GET /crew/members/by-thread/:threadId), then calls the 001 engine op
// AS that member. The agent never passes its own id or the run id — identity
// comes from the thread (research D1/D2).
import type { BbPluginApi, PluginAgentToolContext } from "@get-bb/plugin-sdk";
import type { EmbeddedEngine } from "./vendor/engine.mjs";
import { engineIsCurrent, ENGINE_NOT_READY, ENGINE_RESPONSE_UNCERTAIN, type GetConnection, type EngineConnection } from './lib/engine-service';
import { supervisionOperations } from './vendor/plugin-contracts.mjs';
import { isCrewStartReceipt, START_RESPONSE_UNCERTAIN } from "./lib/crew-start-receipt";

interface Member {
  id: string;
  role: "planner" | "worker" | "reviewer";
  crewRunId: string;
  state: string;
}

type ToolResult = string | { content: Array<{ type: "text"; text: string }>; isError?: boolean };

function err(text: string): ToolResult {
  return { content: [{ type: "text" as const, text }], isError: true };
}

/** Our ids are ULIDs and task ids like `<ulid>:<short>` — allow those chars
 *  only, so an agent-supplied id can never inject a URL path segment. */
function validId(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9_:.-]{1,200}$/.test(v);
}

export function registerCrewTools(
  bb: BbPluginApi,
  source: GetConnection | {
    baseUrl: string; token: string; onMutation?: () => void;
    issueSupervisorProof?: EmbeddedEngine["issueSupervisorProof"];
  },
): void {
  type Connection = { baseUrl: string; token: string; onMutation?: () => void;
    issueSupervisorProof?: EmbeddedEngine['issueSupervisorProof']; guard?: EngineConnection };
  function connection(signal?: AbortSignal): Connection | undefined {
    if (typeof source !== 'function') return source;
    const guard = source(signal);
    return guard && { baseUrl: guard.baseUrl, token: guard.token, guard, issueSupervisorProof: guard.embedded?.issueSupervisorProof };
  }
  const missing = () => err(JSON.stringify({ code: 'ENGINE_NOT_READY', message: ENGINE_NOT_READY }));

  async function call(
    cfg: Connection, path: string,
    opts: { method?: string; body?: unknown; actorId: string; proof?: string },
    onAdmission?: () => void,
  ): Promise<{ status: number; data: unknown }> {
    // Only advertise a JSON body when we actually send one — Fastify rejects an
    // empty body under `content-type: application/json` (FST_ERR_CTP_EMPTY_JSON_BODY),
    // which would turn a bodyless POST (e.g. claim) into a 400 the engine masks.
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
    else headers["x-postbox-actor"] = opts.actorId;
    if (opts.proof !== undefined) headers["x-postbox-supervisor-proof"] = opts.proof;
    const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    cfg.guard?.assertCurrent();
    try {
      onAdmission?.();
      const res = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/v1${path}`, {
        method: opts.method ?? "GET", headers, signal: cfg.guard?.signal,
        ...(body === undefined ? {} : { body }),
      });
      const data = res.status === 204 ? null : await res.json().catch(() => null);
      cfg.guard?.assertCurrent();
      if (res.ok && opts.method && opts.method !== "GET") { try { cfg.onMutation?.(); } catch { /* observer only */ } }
      return { status: res.status, data };
    } catch (error) {
      if (cfg.guard?.signal.aborted) throw new Error(opts.method && opts.method !== 'GET' ? ENGINE_RESPONSE_UNCERTAIN : ENGINE_NOT_READY);
      throw error;
    }
  }

  type MemberWithCall = Member & { call: (path: string, opts: Parameters<typeof call>[2]) => ReturnType<typeof call> };
  async function withMember(
    ctx: { threadId: string; signal?: AbortSignal },
    fn: (m: MemberWithCall) => Promise<ToolResult>,
  ): Promise<ToolResult> {
    const cfg = connection(ctx.signal);
    if (!cfg) return missing();
    if (cfg.token) {
      return err(
        "Native crew member tools cannot use a shared external bearer credential. " +
          "Use per-member authenticated HTTP/MCP credentials instead.",
      );
    }
    let admittedMutation = false;
    const invalidated = () => admittedMutation ? err(ENGINE_RESPONSE_UNCERTAIN) : missing();
    try {
      const bound: MemberWithCall['call'] = (path, opts) => call(cfg, path, opts, () => {
        if (opts.method && opts.method !== 'GET') admittedMutation = true;
      });
      const res = await bound(`/crew/members/by-thread/${encodeURIComponent(ctx.threadId)}`, { actorId: 'postbox-crew' });
      if (!engineIsCurrent(cfg.guard)) return invalidated();
      if (res.status !== 200 || !res.data) return err('You are not a member of a Postbox crew run; there is nothing to drive.');
      const result = await fn({ ...(res.data as Member), call: bound });
      return engineIsCurrent(cfg.guard) ? result : invalidated();
    } catch (e) {
      if (!engineIsCurrent(cfg.guard)) return invalidated();
      return err(`crew tool failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const ok = (data: unknown): string => (typeof data === "string" ? data : JSON.stringify(data));

  bb.agents.registerTool({
    name: "crew_status",
    description: "Show your crew run's live state: task graph, members, and review decisions.",
    parameters: { type: "object", properties: {} },
    execute: (_params: unknown, ctx: { threadId: string }) =>
      withMember(ctx, async (m) => {
        const r = await m.call(`/crew/runs/${m.crewRunId}`, { actorId: m.id });
        return ok(r.data);
      }),
  });

  bb.agents.registerTool({
    name: "crew_submit_plan",
    description: "PLANNER: submit the task graph for your run (tasks with dependencies).",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              description: { type: "string" },
              dependsOn: { type: "array", items: { type: "string" } },
            },
            required: ["id", "description"],
          },
        },
      },
      required: ["tasks"],
    },
    execute: (params: unknown, ctx: { threadId: string }) =>
      withMember(ctx, async (m) => {
        const r = await m.call(`/crew/runs/${m.crewRunId}/plan`, {
          method: "PUT",
          body: { tasks: (params as { tasks: unknown[] }).tasks },
          actorId: m.id,
        });
        if (r.status >= 400) return err(ok(r.data));
        return "Plan submitted; the run is now executing.";
      }),
  });

  bb.agents.registerTool({
    name: "crew_claim_task",
    description: "WORKER: claim the next ready task in your run (returns the task, or none).",
    parameters: { type: "object", properties: {} },
    execute: (_params: unknown, ctx: { threadId: string }) =>
      withMember(ctx, async (m) => {
        const r = await m.call(`/crew/runs/${m.crewRunId}/tasks/claim`, {
          method: "POST",
          actorId: m.id,
        });
        if (r.status === 204) return "No ready tasks right now. If the run is still executing, wait and try again; otherwise stop.";
        return ok(r.data);
      }),
  });

  bb.agents.registerTool({
    name: "crew_recover_review",
    description: "PLANNER: diagnose a capped NEEDS_WORK review; grant one correction or escalate. Use reviewRecoveries and current revision from crew_status.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        key: { type: "string", minLength: 1 },
        expectedRevision: { type: "integer", minimum: 0 },
        reviewId: { type: "string", minLength: 1 },
        action: { type: "string", enum: ["retry", "escalate"] },
        guidance: { type: "string", minLength: 1 },
      },
      required: ["taskId", "key", "expectedRevision", "reviewId", "action", "guidance"],
      additionalProperties: false,
    },
    execute: (params: unknown, ctx: { threadId: string }) =>
      withMember(ctx, async (m) => {
        const { taskId, ...body } = params as { taskId: string; key: string; expectedRevision: number; reviewId: string; action: string; guidance: string };
        if (!validId(taskId)) return err("invalid taskId");
        const r = await m.call(`/crew/runs/${encodeURIComponent(m.crewRunId)}/tasks/${encodeURIComponent(taskId)}/recover-review`, { method: "POST", actorId: m.id, body });
        return r.status >= 400 ? err(ok(r.data)) : ok(r.data);
      }),
  });

  bb.agents.registerTool({
    name: "crew_report_outcome",
    description: "WORKER: report a claimed task as completed or failed; include expectedAttempt from the claim and a structured blocker for a dependency, decision, or execution failure.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        outcome: { type: "string", enum: ["completed", "failed"] },
        note: { type: "string" },
        expectedAttempt: { type: "integer", minimum: 0 },
        blocker: { type: "object", properties: { kind: { type: "string", enum: ["technical_dependency", "owner_decision", "execution_failure"] }, reason: { type: "string" }, references: { type: "array", items: { type: "string" } }, evidence: { type: "array", items: { type: "string" } }, suggestedPrerequisite: { type: "string" } }, required: ["kind", "reason", "references", "evidence"], additionalProperties: false },
      },
      required: ["taskId", "outcome"],
    },
    execute: (params: unknown, ctx: { threadId: string }) =>
      withMember(ctx, async (m) => {
        const { taskId, ...body } = params as { taskId: string; outcome: string; note?: string; blocker?: unknown; expectedAttempt?: number };
        if (!validId(taskId)) return err("invalid taskId");
        const r = await m.call(
          `/crew/runs/${encodeURIComponent(m.crewRunId)}/tasks/${encodeURIComponent(taskId)}/outcome`,
          {
            method: "POST",
            body,
            actorId: m.id,
          },
        );
        if (r.status >= 400) return err(ok(r.data));
        return `Task ${taskId} reported ${body.outcome}.`;
      }),
  });

  const stringArray = { type: "array", items: { type: "string" } };
  const assessment = { type: "object", properties: { inScope: { type: "boolean" }, rationale: { type: "string" } }, required: ["inScope", "rationale"], additionalProperties: false };
  bb.agents.registerTool({
    name: "crew_request_change",
    description: "PLANNER: request a bounded graph change in this run.",
    parameters: { type: "object", properties: { key: { type: "string" }, affectedTaskIds: stringArray, scopeRationale: { type: "string" }, reason: { type: "string" }, references: stringArray, evidence: stringArray, blockerId: { type: "string" }, requiresDecision: { type: "boolean" }, assessment }, required: ["key", "affectedTaskIds", "scopeRationale", "reason", "references", "evidence", "requiresDecision"], additionalProperties: false },
    execute: (params: unknown, ctx: { threadId: string }) => withMember(ctx, async (m) => {
      const r = await m.call(`/crew/runs/${encodeURIComponent(m.crewRunId)}/change-requests`, { method: "POST", body: params, actorId: m.id });
      return r.status >= 400 ? err(ok(r.data)) : ok(r.data);
    }),
  });
  bb.agents.registerTool({
    name: "crew_amend_graph",
    description: "PLANNER: apply an additive, revision-checked graph amendment.",
    parameters: { type: "object", properties: { key: { type: "string" }, requestId: { type: "string" }, expectedRevision: { type: "integer" }, assessment, tasks: { type: "array", items: { type: "object", properties: { id: { type: "string" }, description: { type: "string" }, dependsOn: stringArray, role: { type: "string" } }, required: ["id", "description"], additionalProperties: false } }, edges: { type: "array", items: { type: "object", properties: { taskId: { type: "string" }, dependsOn: { type: "string" } }, required: ["taskId", "dependsOn"], additionalProperties: false } } }, required: ["key", "requestId", "expectedRevision", "assessment", "tasks", "edges"], additionalProperties: false },
    execute: (params: unknown, ctx: { threadId: string }) => withMember(ctx, async (m) => {
      const r = await m.call(`/crew/runs/${encodeURIComponent(m.crewRunId)}/amendments`, { method: "POST", body: params, actorId: m.id });
      return r.status >= 400 ? err(ok(r.data)) : ok(r.data);
    }),
  });

  bb.agents.registerTool({
    name: "crew_submit_review",
    description: "REVIEWER: record SHIP / NEEDS_WORK / MAJOR_RETHINK for a completed task; include expectedAttempt from the task inspected.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        decision: { type: "string", enum: ["SHIP", "NEEDS_WORK", "MAJOR_RETHINK"] },
        feedback: { type: "string" },
        expectedAttempt: { type: "integer", minimum: 0 },
      },
      required: ["taskId", "decision", "feedback"],
    },
    execute: (params: unknown, ctx: { threadId: string }) =>
      withMember(ctx, async (m) => {
        const { taskId, ...body } = params as { taskId: string; decision: string; feedback: string; expectedAttempt?: number };
        if (!validId(taskId)) return err("invalid taskId");
        const r = await m.call(
          `/crew/runs/${encodeURIComponent(m.crewRunId)}/tasks/${encodeURIComponent(taskId)}/reviews`,
          {
            method: "POST",
            body,
            actorId: m.id,
          },
        );
        if (r.status >= 400) return err(ok(r.data));
        return ok(r.data);
      }),
  });

  bb.agents.registerTool({
    name: "crew_heartbeat",
    description: "Signal you are alive and set your current activity.",
    parameters: {
      type: "object",
      properties: { currentActivity: { type: "string" } },
    },
    execute: (params: unknown, ctx: { threadId: string }) =>
      withMember(ctx, async (m) => {
        await m.call(`/presence/heartbeat`, {
          method: "POST",
          body: { currentActivity: (params as { currentActivity?: string }).currentActivity ?? "" },
          actorId: m.id,
        });
        return "ok";
      }),
  });

  bb.agents.registerTool({
    name: "crew_reserve",
    description: "WORKER: reserve a file path before editing it (prevents clobbering).",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
    execute: (params: unknown, ctx: { threadId: string }) =>
      withMember(ctx, async (m) => {
        const r = await m.call(`/reservations`, {
          method: "POST",
          body: { path: (params as { path: string }).path, crewRunId: m.crewRunId },
          actorId: m.id,
        });
        if (r.status >= 400) return err(ok(r.data));
        return ok(r.data);
      }),
  });

  bb.agents.registerTool({
    name: "crew_release",
    description: "WORKER: release a file reservation you hold.",
    parameters: {
      type: "object",
      properties: { reservationId: { type: "string" } },
      required: ["reservationId"],
    },
    execute: (params: unknown, ctx: { threadId: string }) =>
      withMember(ctx, async (m) => {
        const id = (params as { reservationId: string }).reservationId;
        if (!validId(id)) return err("invalid reservationId");
        await m.call(`/reservations/${encodeURIComponent(id)}`, {
          method: "DELETE",
          actorId: m.id,
        });
        return "released";
      }),
  });

  const supervisorActor = (context: PluginAgentToolContext) => `postbox-supervisor:${context.threadId}`;
  const forbidden = (cfg: Connection) =>
    err(JSON.stringify({
      code: "FORBIDDEN",
      message: cfg.token
        ? "A shared bearer credential cannot attest an embedded native supervisor origin."
        : "A current embedded native supervisor origin is required.",
    }));
  for (const contract of Object.values(supervisionOperations)) {
    bb.agents.registerTool({
      name: contract.native,
      description: `OPERATOR: ${contract.description}`,
      parameters: contract.schema,
      execute: async (params: unknown, ctx: PluginAgentToolContext) => {
        const cfg = connection(ctx.signal);
        if (!cfg) return missing();
        const issuer = cfg.token ? undefined : cfg.issueSupervisorProof;
        if (!issuer || !ctx.threadId || !ctx.projectId) return forbidden(cfg);
        let proof: string;
        try { proof = issuer(ctx); } catch { return engineIsCurrent(cfg.guard) ? forbidden(cfg) : missing(); }
        let admitted = false;
        try {
          const result = await call(cfg, `/crew/supervision/${contract.path}`, {
            method: "POST", body: params, actorId: supervisorActor(ctx), proof,
          }, () => { admitted = true; });
          cfg.guard?.assertCurrent();
          return result.status >= 400 ? err(ok(result.data)) : ok(result.data);
        } catch {
          if ((!admitted || contract.path === 'query') && !engineIsCurrent(cfg.guard)) return missing();
          return err(JSON.stringify({ code: "INTERNAL", message: "Supervision request did not return. Query the original run and reuse the exact command key for any receipt replay." }));
        }
      },
    });
  }

  // Feature 012 (FR-003): start a crew for THIS thread's repo in plain language.
  // Unlike the tools above, the caller need not be a crew member — any chatting
  // agent can run it. The engine resolves the repo from the calling thread id
  // (ctx.threadId), so no repo path is passed; a bad/empty brief starts nothing.
  bb.agents.registerTool({
    name: "postbox_start_crew",
    description:
      "Start a self-driving Postbox crew for THIS thread's repo from a brief. Spawns planner/worker/reviewer agents that plan, work, and review the brief until done; watch it in the Postbox panel.",
    parameters: {
      type: "object",
      properties: {
        brief: { type: "string", description: "What the crew should accomplish." },
        supervision: { type: "string", enum: ["auto", "required", "off"], description: "auto supervises on the embedded native host. required refuses if unavailable. off starts an ordinary crew." },
        workers: { type: "number", description: "Max parallel workers (1-10)." },
        isolation: {
          type: "string",
          enum: ["shared", "worktree"],
          description: "shared = run in the repo; worktree = a fresh git worktree.",
        },
      },
      required: ["brief"],
    },
    execute: async (params: unknown, ctx: PluginAgentToolContext) => {
      const p = params as { brief?: unknown; workers?: unknown; isolation?: unknown; supervision?: unknown };
      const mode = p.supervision ?? "auto";
      if (mode !== "auto" && mode !== "required" && mode !== "off")
        return err(JSON.stringify({ code: "INVALID_BODY", message: "Invalid supervision mode." }));
      const cfg = connection(ctx.signal);
      if (!cfg) return missing();
      const issuer = cfg.token ? undefined : cfg.issueSupervisorProof;
      const canIssue = issuer && ctx.threadId && ctx.projectId;
      if (mode === "required" && !canIssue) return forbidden(cfg);
      if (!ctx.threadId)
        return err("No calling thread id is available, so the repo cannot be resolved.");
      const brief = typeof p.brief === "string" ? p.brief.trim() : "";
      if (brief === "") return err("A non-empty brief is required to start a crew.");
      const body: {
        threadId: string;
        brief: string;
        supervision: "auto" | "required" | "off";
        workers?: number;
        isolation?: "shared" | "worktree";
      } = { threadId: ctx.threadId, brief, supervision: mode };
      if (typeof p.workers === "number" && Number.isFinite(p.workers))
        body.workers = Math.trunc(p.workers);
      if (p.isolation === "shared" || p.isolation === "worktree") body.isolation = p.isolation;
      let proof: string | undefined;
      if (mode !== "off" && canIssue) {
        try { proof = issuer(ctx); } catch { return engineIsCurrent(cfg.guard) ? forbidden(cfg) : missing(); }
      }
      let admitted = false;
      try {
        const r = await call(cfg, "/crew/runs/from-thread", {
          method: "POST",
          body,
          actorId: proof === undefined ? "postbox-crew" : supervisorActor(ctx),
          proof,
        }, () => { admitted = true; });
        cfg.guard?.assertCurrent();
        if (r.status >= 400) return err(`Could not start the crew: ${ok(r.data)}`);
        if (r.status !== 201 || !isCrewStartReceipt(r.data, proof !== undefined)) return err(START_RESPONSE_UNCERTAIN);
        const result = r.data;
        const runId = result.id;
        const supervision = result?.supervision === "supervised"
          ? "supervision=supervised. Inspect owned follow-ups with postbox_supervision."
          : `supervision=unbound (${result?.supervisionReason ?? "trusted_native_origin_unavailable"}).`;
        return `Started crew run ${runId} for this thread's repo. ${supervision} Watch it in the Postbox panel → Crew runs → ${runId}.`;
      } catch {
        if (!admitted && !engineIsCurrent(cfg.guard)) return missing();
        return err(START_RESPONSE_UNCERTAIN);
      }
    },
  });

  bb.log.info("postbox crew agent tools registered");
}
