// Feature 003 — the crew agent tools.
//
// Registered via bb.agents.registerTool so any spawned crew agent can drive its
// run. Each tool resolves the CALLING THREAD (ctx.threadId) → its crew member
// (engine GET /crew/members/by-thread/:threadId), then calls the 001 engine op
// AS that member. The agent never passes its own id or the run id — identity
// comes from the thread (research D1/D2).
import type { BbPluginApi } from "@get-bb/plugin-sdk";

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
  cfg: { baseUrl: string; token: string; onMutation?: () => void },
): void {
  const base = cfg.baseUrl.replace(/\/+$/, "");

  async function call(
    path: string,
    opts: { method?: string; body?: unknown; actorId: string; notify?: boolean },
  ): Promise<{ status: number; data: unknown }> {
    // Only advertise a JSON body when we actually send one — Fastify rejects an
    // empty body under `content-type: application/json` (FST_ERR_CTP_EMPTY_JSON_BODY),
    // which would turn a bodyless POST (e.g. claim) into a 400 the engine masks.
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (cfg.token) headers.authorization = `Bearer ${cfg.token}`;
    else headers["x-postbox-actor"] = opts.actorId;
    const res = await fetch(`${base}/v1${path}`, {
      method: opts.method ?? "GET",
      headers,
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    });
    if (res.ok && opts.method && opts.method !== "GET" && opts.notify !== false) { try { cfg.onMutation?.(); } catch { /* observer only */ } }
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

  const ok = (data: unknown): string => (typeof data === "string" ? data : JSON.stringify(data));

  const storageCommand = { key: { type: "string", minLength: 1, maxLength: 200 }, expectedRevision: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } };
  for (const [name, properties] of [
    ["acquire", storageCommand],
    ["release", { leaseId: { type: "string", minLength: 1, maxLength: 200 }, ...storageCommand }],
    ["pin", { poolId: { type: "string", minLength: 1, maxLength: 200 }, reference: { type: "string", minLength: 1, maxLength: 2000 }, reason: { type: "string", minLength: 1, maxLength: 2000 }, ...storageCommand }],
  ] as const) {
    bb.agents.registerTool({
      name: `crew_storage_${name}`,
      description: `Owned Go cache ${name}; advisory leases do not enable cleanup or fence producers.`,
      parameters: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
      execute: (params: unknown, ctx: { threadId: string }) => withMember(ctx.threadId, async (member) => {
        const body = { ...(params as Record<string, unknown>), ...(name === "release" ? {} : { runId: member.crewRunId }), ...(name === "acquire" ? { kind: "go-build-cache" } : {}) };
        const result = await call(`/storage/${name}`, { actorId: member.id, method: "POST", body, notify: false });
        return result.status >= 400 ? err(ok(result.data)) : ok(result.data);
      }),
    });
  }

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
      withMember(ctx.threadId, async (m) => {
        const r = await call(`/crew/runs/${m.crewRunId}/plan`, {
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
      withMember(ctx.threadId, async (m) => {
        const { taskId, ...body } = params as { taskId: string; outcome: string; note?: string; blocker?: unknown; expectedAttempt?: number };
        if (!validId(taskId)) return err("invalid taskId");
        const r = await call(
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
        taskId: { type: "string" },
        decision: { type: "string", enum: ["SHIP", "NEEDS_WORK", "MAJOR_RETHINK"] },
        feedback: { type: "string" },
        expectedAttempt: { type: "integer", minimum: 0 },
      },
      required: ["taskId", "decision", "feedback"],
    },
    execute: (params: unknown, ctx: { threadId: string }) =>
      withMember(ctx.threadId, async (m) => {
        const { taskId, ...body } = params as { taskId: string; decision: string; feedback: string; expectedAttempt?: number };
        if (!validId(taskId)) return err("invalid taskId");
        const r = await call(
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
        workers: { type: "number", description: "Max parallel workers (1-10)." },
        isolation: {
          type: "string",
          enum: ["shared", "worktree"],
          description: "shared = run in the repo; worktree = a fresh git worktree.",
        },
      },
      required: ["brief"],
    },
    execute: async (params: unknown, ctx: { threadId: string }) => {
      if (!ctx.threadId)
        return err("No calling thread id is available, so the repo cannot be resolved.");
      const p = params as { brief?: unknown; workers?: unknown; isolation?: unknown };
      const brief = typeof p.brief === "string" ? p.brief.trim() : "";
      if (brief === "") return err("A non-empty brief is required to start a crew.");
      const body: {
        threadId: string;
        brief: string;
        workers?: number;
        isolation?: "shared" | "worktree";
      } = { threadId: ctx.threadId, brief };
      if (typeof p.workers === "number" && Number.isFinite(p.workers))
        body.workers = Math.trunc(p.workers);
      if (p.isolation === "shared" || p.isolation === "worktree") body.isolation = p.isolation;
      try {
        const r = await call("/crew/runs/from-thread", {
          method: "POST",
          body,
          actorId: "postbox-crew",
        });
        if (r.status >= 400) return err(`Could not start the crew: ${ok(r.data)}`);
        const runId = (r.data as { id?: string } | null)?.id ?? "(unknown)";
        return `Started crew run ${runId} for this thread's repo. Watch it in the Postbox panel → Crew runs → ${runId}.`;
      } catch (e) {
        return err(`Could not start the crew: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  });

  bb.log.info("postbox crew agent tools registered");
}
