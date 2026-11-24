// Feature 003 — the crew agent tools.
//
// Registered via bb.agents.registerTool so any spawned crew agent can drive its
// run. The registered host verifies the SDK thread and resolves output
// authority through the embedded engine. Other inherited tools continue to
// look up the member by thread. Callers supply neither actor nor run identity
// for phase output.
import type { BbPluginApi, PluginAgentToolContext } from "@get-bb/plugin-sdk";
import type { EmbeddedEngine } from "./vendor/engine.mjs";
import { supervisionOperations } from "../specs/029-owned-followthrough/schemas";
import { isCrewStartReceipt, START_RESPONSE_UNCERTAIN } from "./lib/crew-start-receipt";

import { validInputHttp, validInputReceipt } from "../src/contracts/crew-input";
import { inputContract, inputOperations } from "../src/contracts/crew-input-schemas";
import { httpStatusForCode } from "../src/domain/errors";
import type { InputAudience, NativeOperation } from "../src/domain/crew-input";
import type { NativeRegistration, RegisterNativeInput } from "../src/services/input-authority";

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
  cfg: {
    baseUrl: string; token: string; onMutation?: () => void;
    registerNativeInput?: EmbeddedEngine["registerNativeInput"];
    resolveConventionalOutput?: EmbeddedEngine["resolveConventionalOutput"];
    /** Old registration seam for v1 fixture and standalone capability only. */
    issueSupervisorProof?: (context: PluginAgentToolContext) => string;
  },
): void {
  const base = cfg.baseUrl.replace(/\/+$/, "");

  async function call(
    path: string,
    opts: { method?: string; body?: unknown; actorId: string; proof?: string; memberProof?: string; signal?: AbortSignal },
  ): Promise<{ status: number; data: unknown }> {
    // Only advertise a JSON body when we actually send one — Fastify rejects an
    // empty body under `content-type: application/json` (FST_ERR_CTP_EMPTY_JSON_BODY),
    // which would turn a bodyless POST (e.g. claim) into a 400 the engine masks.
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
    else headers["x-postbox-actor"] = opts.actorId;
    if (opts.proof !== undefined) headers["x-postbox-supervisor-proof"] = opts.proof;
    if (opts.memberProof !== undefined) headers["x-postbox-member-proof"] = opts.memberProof;
    const res = await fetch(`${base}/v1${path}`, {
      method: opts.method ?? "GET",
      headers,
      signal: opts.signal,
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    });
    if (res.ok && opts.method && opts.method !== "GET") { try { cfg.onMutation?.(); } catch { /* observer only */ } }
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    return { status: res.status, data };
  }

  /** Resolve the calling thread to its crew member, or null. */
  async function member(threadId: string): Promise<Member | null> {
    const res = await call(`/crew/members/by-thread/${encodeURIComponent(threadId)}`, {
      actorId: "postbox-crew",
    });
    return res.status === 200 ? (res.data as Member) : null;
  }

  // Helper: run a tool body with the resolved member, or return a clear error.
  async function withMember(
    threadId: string,
    fn: (m: Member) => Promise<ToolResult>,
  ): Promise<ToolResult> {
    if (cfg.token) {
      return err(
        "Native crew member tools cannot use a shared external bearer credential. " +
          "Use per-member authenticated HTTP/MCP credentials instead.",
      );
    }
    const m = await member(threadId);
    if (!m) return err("You are not a member of a Postbox crew run; there is nothing to drive.");
    try {
      return await fn(m);
    } catch (e) {
      return err(`crew tool failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const native = cfg.token ? undefined : cfg.registerNativeInput;
  const privateDenied = () => err(JSON.stringify({
    code: "FORBIDDEN", message: cfg.token ? "A shared bearer credential cannot authorize native input." : "Current native authority is required",
  }));
  async function attestContext(ctx: PluginAgentToolContext) {
    ctx.signal.throwIfAborted();
    const thread = await bb.sdk.threads.get({ threadId: ctx.threadId, signal: ctx.signal });
    ctx.signal.throwIfAborted();
    if (!ctx.projectId || thread.id !== ctx.threadId || thread.projectId !== ctx.projectId ||
      thread.archivedAt !== null || thread.deletedAt !== null) throw new Error("Native thread is unavailable");
  }
  async function attest(register: RegisterNativeInput, ctx: PluginAgentToolContext, audience: InputAudience, operation: NativeOperation) {
    await attestContext(ctx);
    return register(ctx, audience, operation);
  }

  async function withNative(
    ctx: PluginAgentToolContext, audience: InputAudience, operation: NativeOperation,
    fn: (registered: NativeRegistration) => Promise<ToolResult>,
  ): Promise<ToolResult> {
    if (!native) return privateDenied();
    let registered: NativeRegistration;
    try { registered = await attest(native, ctx, audience, operation); } catch { return privateDenied(); }
    try { return await fn(registered); }
    catch { return err(JSON.stringify({ code: "INTERNAL", message: "Response unavailable. Inspect committed state before retrying." })); }
    finally { registered.close(); }
  }

  async function withOutputMember(
    ctx: PluginAgentToolContext, operation: "plan" | "outcome" | "review", params: unknown,
    fn: (runId: string, actorId: string, memberProof?: string) => Promise<ToolResult>,
  ) {
    const body = params && typeof params === "object" ? params : {};
    const hasContinuation = "inputContinuationId" in body;
    if (!native) {
      if (hasContinuation) return privateDenied();
      return withMember(ctx.threadId, (m) => fn(m.crewRunId, m.id));
    }
    let registered: NativeRegistration | undefined;
    let conventional: { actorId: string; runId: string } | undefined;
    try {
      await attestContext(ctx);
      conventional = cfg.resolveConventionalOutput?.(ctx, {
        operation,
        taskId: "taskId" in body && typeof body.taskId === "string" ? body.taskId : undefined,
        hasContinuation,
      });
      if (!conventional) registered = native(ctx, "member", operation);
    } catch { return privateDenied(); }
    try {
      if (conventional) return await fn(conventional.runId, conventional.actorId);
      if (registered?.runId) return await fn(registered.runId, registered.actorId, registered.proof);
      return privateDenied();
    } catch { return uncertainOutput(); }
    finally { registered?.close(); }
  }

  const uncertainOutput = () => err("Output response is missing or invalid. Inspect the committed run and task before resending.");
  function protectedError(status: number, value: unknown, schema: "StartError" | "OutputError" | "Error") {
    if (!validInputHttp(schema, value)) return false;
    return httpStatusForCode[(value as { code: keyof typeof httpStatusForCode }).code] === status;
  }
  const isOk = (value: unknown) => validInputHttp("Ok", value);

  const ok = (data: unknown): string => (typeof data === "string" ? data : JSON.stringify(data));

  bb.agents.registerTool({
    name: "crew_status",
    description: "Show your crew run's live state: task graph, members, and review decisions.",
    parameters: { type: "object", properties: {} },
    execute: (_params: unknown, ctx: { threadId: string }) =>
      withMember(ctx.threadId, async (m) => {
        const r = await call(`/crew/runs/${m.crewRunId}`, { actorId: m.id });
        return ok(r.data);
      }),
  });

  bb.agents.registerTool({
    name: "crew_submit_plan",
    description: "PLANNER: submit the task graph for your run (tasks with dependencies).",
    parameters: {
      type: "object",
      properties: {
        inputContinuationId: { type: "string", pattern: "^[A-Za-z0-9_.:-]{1,200}$" },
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
    execute: (params: unknown, ctx: PluginAgentToolContext) =>
      withOutputMember(ctx, "plan", params, async (runId, actorId, memberProof) => {
        const r = await call(`/crew/runs/${runId}/plan`, {
          method: "PUT",
          body: params,
          actorId, memberProof, signal: ctx.signal,
        });
        if (r.status >= 400) {
          if (memberProof && !protectedError(r.status, r.data, "OutputError")) return uncertainOutput();
          return err(ok(r.data));
        }
        if (r.status !== 200 || !isOk(r.data)) return uncertainOutput();
        return "Plan submitted; the run is now executing.";
      }),
  });

  bb.agents.registerTool({
    name: "crew_claim_task",
    description: "WORKER: claim the next ready task in your run (returns the task, or none).",
    parameters: { type: "object", properties: {} },
    execute: (_params: unknown, ctx: { threadId: string }) =>
      withMember(ctx.threadId, async (m) => {
        const r = await call(`/crew/runs/${m.crewRunId}/tasks/claim`, {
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
      withMember(ctx.threadId, async (m) => {
        const { taskId, ...body } = params as { taskId: string; key: string; expectedRevision: number; reviewId: string; action: string; guidance: string };
        if (!validId(taskId)) return err("invalid taskId");
        const r = await call(`/crew/runs/${encodeURIComponent(m.crewRunId)}/tasks/${encodeURIComponent(taskId)}/recover-review`, { method: "POST", actorId: m.id, body });
        return r.status >= 400 ? err(ok(r.data)) : ok(r.data);
      }),
  });

  bb.agents.registerTool({
    name: "crew_report_outcome",
    description: "WORKER: report a claimed task as completed or failed; include expectedAttempt from the claim and a structured blocker for a dependency, decision, or execution failure.",
    parameters: {
      type: "object",
      properties: {
        inputContinuationId: { type: "string", pattern: "^[A-Za-z0-9_.:-]{1,200}$" },
        taskId: { type: "string" },
        outcome: { type: "string", enum: ["completed", "failed"] },
        note: { type: "string" },
        expectedAttempt: { type: "integer", minimum: 0 },
        blocker: { type: "object", properties: { kind: { type: "string", enum: ["technical_dependency", "owner_decision", "execution_failure"] }, reason: { type: "string" }, references: { type: "array", items: { type: "string" } }, evidence: { type: "array", items: { type: "string" } }, suggestedPrerequisite: { type: "string" } }, required: ["kind", "reason", "references", "evidence"], additionalProperties: false },
      },
      required: ["taskId", "outcome"],
    },
    execute: (params: unknown, ctx: PluginAgentToolContext) =>
      withOutputMember(ctx, "outcome", params, async (runId, actorId, memberProof) => {
        const { taskId, ...body } = params as { taskId: string; outcome: string; note?: string; blocker?: unknown; expectedAttempt?: number };
        if (!validId(taskId)) return err("invalid taskId");
        const r = await call(
          `/crew/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/outcome`,
          {
            method: "POST",
            body,
            actorId, memberProof, signal: ctx.signal,
          },
        );
        if (r.status >= 400) {
          if (memberProof && !protectedError(r.status, r.data, "Error")) return uncertainOutput();
          return err(ok(r.data));
        }
        if (r.status !== 200 || !isOk(r.data)) return uncertainOutput();
        return `Task ${taskId} reported ${body.outcome}.`;
      }),
  });

  const stringArray = { type: "array", items: { type: "string" } };
  const assessment = { type: "object", properties: { inScope: { type: "boolean" }, rationale: { type: "string" } }, required: ["inScope", "rationale"], additionalProperties: false };
  bb.agents.registerTool({
    name: "crew_request_change",
    description: "PLANNER: request a bounded graph change in this run.",
    parameters: { type: "object", properties: { key: { type: "string" }, affectedTaskIds: stringArray, scopeRationale: { type: "string" }, reason: { type: "string" }, references: stringArray, evidence: stringArray, blockerId: { type: "string" }, requiresDecision: { type: "boolean" }, assessment }, required: ["key", "affectedTaskIds", "scopeRationale", "reason", "references", "evidence", "requiresDecision"], additionalProperties: false },
    execute: (params: unknown, ctx: { threadId: string }) => withMember(ctx.threadId, async (m) => {
      const r = await call(`/crew/runs/${encodeURIComponent(m.crewRunId)}/change-requests`, { method: "POST", body: params, actorId: m.id });
      return r.status >= 400 ? err(ok(r.data)) : ok(r.data);
    }),
  });
  bb.agents.registerTool({
    name: "crew_amend_graph",
    description: "PLANNER: apply an additive, revision-checked graph amendment.",
    parameters: { type: "object", properties: { key: { type: "string" }, requestId: { type: "string" }, expectedRevision: { type: "integer" }, assessment, tasks: { type: "array", items: { type: "object", properties: { id: { type: "string" }, description: { type: "string" }, dependsOn: stringArray, role: { type: "string" } }, required: ["id", "description"], additionalProperties: false } }, edges: { type: "array", items: { type: "object", properties: { taskId: { type: "string" }, dependsOn: { type: "string" } }, required: ["taskId", "dependsOn"], additionalProperties: false } } }, required: ["key", "requestId", "expectedRevision", "assessment", "tasks", "edges"], additionalProperties: false },
    execute: (params: unknown, ctx: { threadId: string }) => withMember(ctx.threadId, async (m) => {
      const r = await call(`/crew/runs/${encodeURIComponent(m.crewRunId)}/amendments`, { method: "POST", body: params, actorId: m.id });
      return r.status >= 400 ? err(ok(r.data)) : ok(r.data);
    }),
  });

  bb.agents.registerTool({
    name: "crew_submit_review",
    description: "REVIEWER: record SHIP / NEEDS_WORK / MAJOR_RETHINK for a completed task; include expectedAttempt from the task inspected.",
    parameters: {
      type: "object",
      properties: {
        inputContinuationId: { type: "string", pattern: "^[A-Za-z0-9_.:-]{1,200}$" },
        taskId: { type: "string" },
        decision: { type: "string", enum: ["SHIP", "NEEDS_WORK", "MAJOR_RETHINK"] },
        feedback: { type: "string" },
        expectedAttempt: { type: "integer", minimum: 0 },
      },
      required: ["taskId", "decision", "feedback"],
    },
    execute: (params: unknown, ctx: PluginAgentToolContext) =>
      withOutputMember(ctx, "review", params, async (runId, actorId, memberProof) => {
        const { taskId, ...body } = params as { taskId: string; decision: string; feedback: string; expectedAttempt?: number };
        if (!validId(taskId)) return err("invalid taskId");
        const r = await call(
          `/crew/runs/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}/reviews`,
          {
            method: "POST",
            body,
            actorId, memberProof, signal: ctx.signal,
          },
        );
        if (r.status >= 400) {
          if (memberProof && !protectedError(r.status, r.data, "Error")) return uncertainOutput();
          return err(ok(r.data));
        }
        if (r.status !== 200 || !validInputHttp("ReviewResult", r.data)) return uncertainOutput();
        const task = r.data as { id: string; state: string };
        if (task.id !== taskId || !["blocked", "ready", "completed", "needs_human"].includes(task.state))
          return uncertainOutput();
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
      withMember(ctx.threadId, async (m) => {
        await call(`/presence/heartbeat`, {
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
      withMember(ctx.threadId, async (m) => {
        const r = await call(`/reservations`, {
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
      withMember(ctx.threadId, async (m) => {
        const id = (params as { reservationId: string }).reservationId;
        if (!validId(id)) return err("invalid reservationId");
        await call(`/reservations/${encodeURIComponent(id)}`, {
          method: "DELETE",
          actorId: m.id,
        });
        return "released";
      }),
  });

  const issuer = cfg.token || native ? undefined : cfg.issueSupervisorProof;
  const supervisorActor = (context: PluginAgentToolContext) => `postbox-supervisor:${context.threadId}`;
  const forbidden = () =>
    err(JSON.stringify({
      code: "FORBIDDEN",
      message: cfg.token
        ? "A shared bearer credential cannot attest an embedded native supervisor origin."
        : "A current embedded native supervisor origin is required.",
    }));
  for (const [operation, contract] of Object.entries(supervisionOperations)) {
    bb.agents.registerTool({
      name: contract.native,
      description: `OPERATOR: ${contract.description}`,
      parameters: contract.schema,
      execute: async (params: unknown, ctx: PluginAgentToolContext) => {
        if (native) return withNative(ctx, "owner", `supervision-${operation}` as NativeOperation, async (registered) => {
          const status = await call(`/crew/supervision/${contract.path}`, {
            method: "POST", body: params, actorId: registered.actorId, proof: registered.proof, signal: ctx.signal,
          });
          return status.status >= 400 ? err(ok(status.data)) : ok(status.data);
        });
        if (!issuer || !ctx.threadId || !ctx.projectId) return forbidden();
        let proof: string;
        try { proof = issuer(ctx); } catch { return forbidden(); }
        try {
          const result = await call(`/crew/supervision/${contract.path}`, {
            method: "POST", body: params, actorId: supervisorActor(ctx), proof,
          });
          return result.status >= 400 ? err(ok(result.data)) : ok(result.data);
        } catch {
          return err(JSON.stringify({ code: "INTERNAL", message: "Supervision request did not return. Query the original run and reuse the exact command key for any receipt replay." }));
        }
      },
    });
  }

  for (const operation of inputOperations) {
    const contract = inputContract(operation);
    const audiences: InputAudience[] = operation === "query" ? ["owner", "member"] :
      ["ask", "ack-reply", "continue"].includes(operation) ? ["member"] : ["owner"];
    for (const audience of audiences) bb.agents.registerTool({
      name: `${audience === "owner" ? "postbox" : "crew"}_input_${operation.replaceAll("-", "_")}`,
      description: contract.description,
      parameters: contract.schema,
      execute: (params: unknown, ctx: PluginAgentToolContext) => withNative(ctx, audience, operation, async (registered) => {
        const result = await call(`/crew/input/${operation}`, {
          method: "POST", body: params, actorId: registered.actorId, signal: ctx.signal,
          ...(audience === "owner" ? { proof: registered.proof } : { memberProof: registered.proof }),
        });
        if (result.status >= 400) return err(ok(result.data));
        if (result.status !== 200 || !validInputReceipt(operation, result.data))
          return err("Private receipt is missing or invalid. Query committed state and use the same command key for exact replay.");
        const receipt = result.data as { runId?: string; item?: { runId: string; itemId: string } };
        const request = params as { runId?: string; itemId?: string };
        if ((receipt.runId ?? receipt.item?.runId) !== undefined &&
          (receipt.runId ?? receipt.item?.runId) !== request.runId ||
          (request.itemId && receipt.item && request.itemId !== receipt.item.itemId))
          return err("Private receipt does not match the requested scope. Inspect committed state.");
        return ok(result.data);
      }),
    });
  }

  for (const operation of ["pause", "resume"] as const) bb.agents.registerTool({
    name: `postbox_${operation}_crew`,
    description: `${operation === "pause" ? "Pause" : "Release a manual pause on"} the owned crew through current native authority.`,
    parameters: { type: "object", properties: { crewRunId: { type: "string" } }, required: ["crewRunId"], additionalProperties: false },
    execute: (params: unknown, ctx: PluginAgentToolContext) => withNative(ctx, "owner", operation, async (registered) => {
      const { crewRunId } = params as { crewRunId: string };
      if (!validId(crewRunId)) return err(JSON.stringify({ code: "INVALID_BODY", message: "Invalid request body" }));
      const result = await call(`/crew/runs/${encodeURIComponent(crewRunId)}/${operation}`, {
        method: "POST", actorId: registered.actorId, proof: registered.proof, signal: ctx.signal,
      });
      return result.status === 202 && isOk(result.data) ? ok(result.data) : err(ok(result.data));
    }),
  });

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
      const canIssue = (native || issuer) && ctx.threadId && ctx.projectId;
      if (mode === "required" && !canIssue) return forbidden();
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
      let actorId = "postbox-crew";
      let registered: NativeRegistration | undefined;
      if (native) {
        try {
          registered = await attest(native, ctx, "owner", "start");
          actorId = registered.actorId;
          proof = registered.proof;
        } catch { return privateDenied(); }
      } else if (mode !== "off" && issuer && canIssue) {
        try { proof = issuer(ctx); actorId = supervisorActor(ctx); } catch { return forbidden(); }
      }
      try {
        const r = await call("/crew/runs/from-thread", {
          method: "POST",
          body,
          actorId, proof, signal: ctx.signal,
        });
        if (r.status >= 400) {
          if (native && !protectedError(r.status, r.data, "StartError"))
            return err(START_RESPONSE_UNCERTAIN);
          if (native && r.status === 409 && validInputHttp("StartDispatchUnknownError", r.data))
            return err(`${ok(r.data)} ${START_RESPONSE_UNCERTAIN}`);
          return err(`Could not start the crew: ${ok(r.data)}`);
        }
        if (r.status !== 201 || !isCrewStartReceipt(r.data, proof !== undefined && mode !== "off", !!native)) return err(START_RESPONSE_UNCERTAIN);
        const result = r.data;
        const runId = result.id;
        const supervision = result?.supervision === "supervised"
          ? "supervision=supervised. Inspect owned follow-ups with postbox_supervision."
          : `supervision=unbound (${result?.supervisionReason ?? "trusted_native_origin_unavailable"}).`;
        if (result.initialDispatch) return `Created supervised crew run ${runId}. Initial placement ${result.initialDispatch === "deferred" ? "deferred" : "retry scheduled"}. Inspect postbox_supervision and the existing run before any new launch.`;
        if (result.state === "stopped") return `Created crew run ${runId}. It is now stopped. Inspect the existing run before any new launch.`;
        return `Started crew run ${runId} for this thread's repo. ${supervision} Watch it in the Postbox panel → Crew runs → ${runId}.`;
      } catch {
        return err(START_RESPONSE_UNCERTAIN);
      } finally { registered?.close(); }
    },
  });

  bb.log.info("postbox crew agent tools registered");
}
