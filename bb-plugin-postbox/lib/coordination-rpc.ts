import type { ChangeDecisionBody, ChangeRequestBody, EngineResult } from "../server";
import { ENGINE_NOT_READY, ENGINE_RESPONSE_UNCERTAIN, type EngineConnection } from './engine-service';

type EngineFetch = (
  path: string,
  init: { method: string; body: unknown; signal?: AbortSignal },
) => Promise<EngineResult<unknown>>;

/** Delegate panel actions to the same HTTP contract used by crew tools. */
export function createCoordinationRpc(engineFetch: EngineFetch) {
  type Context = { experimental_signal?: AbortSignal };
  return {
    requestChange: ({ runId, ...body }: ChangeRequestBody & { runId: string }, ctx?: Context) =>
      engineFetch(`/crew/runs/${encodeURIComponent(runId)}/change-requests`, {
        method: "POST",
        body,
        ...(ctx?.experimental_signal ? { signal: ctx.experimental_signal } : {}),
      }),
    decideChange: ({ runId, requestId, ...body }: ChangeDecisionBody & { runId: string }, ctx?: Context) =>
      engineFetch(
        `/crew/runs/${encodeURIComponent(runId)}/change-requests/${encodeURIComponent(requestId)}/decision`,
        { method: "POST", body, ...(ctx?.experimental_signal ? { signal: ctx.experimental_signal } : {}) },
      ),
  };
}

/** Keep engine credentials server-side and preserve definite HTTP status for retry decisions. */
export function createEngineFetch(baseUrl: string, token: string, epoch?: Pick<EngineConnection, 'signal' | 'assertCurrent'>) {
  const base = baseUrl.replace(/\/+$/, "");
  return async function engineFetch<T>(
    path: string,
    init?: { method?: string; body?: unknown; expectedStatus?: number },
  ): Promise<EngineResult<T>> {
    const headers: Record<string, string> = {};
    if (init?.body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    else headers["x-postbox-actor"] = "postbox-panel";
    const mutating = Boolean(init?.method && init.method !== 'GET');
    try { epoch?.assertCurrent(); }
    catch { return { ok: false, error: { code: 'engineNotReady', message: ENGINE_NOT_READY } }; }
    try {
      const res = await fetch(`${base}/v1${path}`, {
        method: init?.method ?? "GET",
        headers,
        ...(epoch ? { signal: epoch.signal } : {}),
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      epoch?.assertCurrent();
      if (res.status === 401)
        return {
          ok: false,
          error: { code: "unauthorized", message: "engine rejected credential", status: 401 },
        };
      if (res.ok && init?.expectedStatus !== undefined && res.status !== init.expectedStatus) {
        await res.body?.cancel().catch(() => {});
        epoch?.assertCurrent();
        return { ok: false, error: { code: "engineError", message: "unexpected success status for creation", status: res.status } };
      }
      if (!res.ok && res.status !== 204) {
        const body: unknown = await res.json().catch(() => null);
        epoch?.assertCurrent();
        const message =
          body && typeof body === "object" && "message" in body && typeof body.message === "string"
            ? body.message
            : `engine returned ${res.status}`;
        return { ok: false, error: { code: "engineError", message, status: res.status } };
      }
      const data = res.status === 204 ? (null as T) : ((await res.json()) as T);
      epoch?.assertCurrent();
      return { ok: true, data };
    } catch {
      if (epoch?.signal.aborted) return mutating
        ? { ok: false, error: { code: 'engineResponseUncertain', message: ENGINE_RESPONSE_UNCERTAIN } }
        : { ok: false, error: { code: 'engineNotReady', message: ENGINE_NOT_READY } };
      return { ok: false, error: { code: "unreachable", message: "cannot reach the engine" } };
    }
  };
}
