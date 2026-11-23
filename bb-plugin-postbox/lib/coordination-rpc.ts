import type { ChangeDecisionBody, ChangeRequestBody, EngineResult } from "../server";

type EngineFetch = (
  path: string,
  init: { method: string; body: unknown },
) => Promise<EngineResult<unknown>>;

/** Delegate panel actions to the same HTTP contract used by crew tools. */
export function createCoordinationRpc(engineFetch: EngineFetch) {
  return {
    requestChange: ({ runId, ...body }: ChangeRequestBody & { runId: string }) =>
      engineFetch(`/crew/runs/${encodeURIComponent(runId)}/change-requests`, {
        method: "POST",
        body,
      }),
    decideChange: ({ runId, requestId, ...body }: ChangeDecisionBody & { runId: string }) =>
      engineFetch(
        `/crew/runs/${encodeURIComponent(runId)}/change-requests/${encodeURIComponent(requestId)}/decision`,
        { method: "POST", body },
      ),
  };
}

/** Keep engine credentials server-side and preserve definite HTTP status for retry decisions. */
export function createEngineFetch(baseUrl: string, token: string) {
  const base = baseUrl.replace(/\/+$/, "");
  return async function engineFetch<T>(
    path: string,
    init?: { method?: string; body?: unknown; expectedStatus?: number },
  ): Promise<EngineResult<T>> {
    const headers: Record<string, string> = {};
    if (init?.body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    else headers["x-postbox-actor"] = "postbox-panel";
    try {
      const res = await fetch(`${base}/v1${path}`, {
        method: init?.method ?? "GET",
        headers,
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      if (res.status === 401)
        return {
          ok: false,
          error: { code: "unauthorized", message: "engine rejected credential", status: 401 },
        };
      if (res.ok && init?.expectedStatus !== undefined && res.status !== init.expectedStatus) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, error: { code: "engineError", message: "unexpected success status for creation", status: res.status } };
      }
      if (!res.ok && res.status !== 204) {
        const body: unknown = await res.json().catch(() => null);
        const message =
          body && typeof body === "object" && "message" in body && typeof body.message === "string"
            ? body.message
            : `engine returned ${res.status}`;
        return { ok: false, error: { code: "engineError", message, status: res.status } };
      }
      const data = res.status === 204 ? (null as T) : ((await res.json()) as T);
      return { ok: true, data };
    } catch {
      return { ok: false, error: { code: "unreachable", message: "cannot reach the engine" } };
    }
  };
}
