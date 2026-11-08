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

/** Result envelope: the raw engine payload, or a typed connection error. */
export type ConnectionErrorCode = "unreachable" | "unauthorized" | "engineError";
export type EngineResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: ConnectionErrorCode; message: string } };

// Display types the frontend casts engine payloads to (the engine is the
// source of truth and already validated these shapes).
export interface RunSummary {
  id: string;
  state: string;
  createdAt: string;
  counts: { tasks: number; shipped: number; needsHuman: number; failed: number; blocked: number };
}
export interface RunDetail {
  id: string;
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
export interface ActorSummary {
  id: string;
  displayName: string;
  kind: string;
}
export interface InboxItem {
  deliveryId: string;
  messageId: string;
  senderActorId: string;
  type: string;
  bodyPreview: string;
  body: unknown;
  state: string;
  createdAt: string;
}

const runIdInput = z.object({ runId: z.string().min(1) });

export const rpcContract = defineRpcContract({
  listRuns: { input: z.null(), output: z.unknown() },
  getRun: { input: runIdInput, output: z.unknown() },
  listActors: { input: z.null(), output: z.unknown() },
  getInbox: {
    input: z.object({
      actorId: z.string().min(1),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    output: z.unknown(),
  },
  pauseRun: { input: runIdInput, output: z.unknown() },
  resumeRun: { input: runIdInput, output: z.unknown() },
  cancelRun: { input: runIdInput, output: z.unknown() },
  steerRun: {
    input: runIdInput.extend({ guidance: z.string().trim().min(1).max(4000) }),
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
    const headers: Record<string, string> = { "content-type": "application/json" };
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
    listActors: () => engineFetch<ActorSummary[]>("/actors"),
    getInbox: ({ actorId, limit }) =>
      engineFetch<InboxItem[]>(`/actors/${encodeURIComponent(actorId)}/inbox?limit=${limit ?? 50}`),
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
  });

  bb.onDispose(() => bb.log.info("postbox panel disposed"));
}
