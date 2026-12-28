import {
  isClaudexorHarness,
  loopbackBaseUrl,
  redactSnippet,
  type ClaudexorHarness,
} from '../../domain/credential-plane';
import type { QuotaWindowState } from '../../domain/wave1-types';
import type { ClaudexorManager } from '../../services/claudexor-manager';
import { classifyProviderQuota } from './quota';
import {
  checkedCwd,
  isReview,
  readTokenUsage,
  record,
  sessionId,
  trackProgress,
  validatedOutcome,
  workerResumeId,
} from './runtime';
import type { StreamEvent } from './runtime';
import type {
  ProviderDriver,
  ProviderDriverOptions,
  ProviderTurnRequest,
  ProviderTurnResult,
  ProviderTurnRole,
} from './types';

/**
 * `ClaudexorDriver` (spec 055 FR-006): runs agent turns through the managed
 * `claudexord` /v2 API with `workspace: 'delegated'`, so Postbox keeps full
 * ownership of the git worktree, review gates, and PR delivery while Claudexor
 * rotates OAuth subscription accounts for the `claude`, `codex`, and `agy`
 * harnesses. Review and QA turns are dispatched read-only; worker rework
 * resumes the sticky thread. A `subscription_window_exhausted` diagnostic — on
 * dispatch or on any poll — maps to `kind: 'quota'` (`paused_limit` with the
 * vendor's `resetsAt`). The slot lease stays `starting` for the whole turn and
 * is released only once the daemon provably cannot write into the worktree
 * anymore; cancelling cancels the delegated run and confirms it is terminal,
 * and anything less than proof (a lost dispatch, 5xx, malformed bodies) leaves
 * the lease `starting` so the pool keeps the worktree quarantined.
 */

export interface ClaudexorTarget {
  harness: ClaudexorHarness;
  model: string | null;
}

/** `'agy/gemini-3-pro'` targets a harness and model; a bare model uses `harness`. */
export function parseTarget(model?: string, harness?: ClaudexorHarness): ClaudexorTarget {
  if (model) {
    const slash = model.indexOf('/');
    if (slash > 0) {
      const prefix = model.slice(0, slash);
      if (!isClaudexorHarness(prefix))
        throw new Error('claudexor model prefix must be a harness (claude, codex, agy)');
      return { harness: prefix, model: model.slice(slash + 1) || null };
    }
  }
  if (!isClaudexorHarness(harness)) throw new Error('claudexor harness is required');
  return { harness, model: model || null };
}

/** A turn may carry its own `harness/model` target; it wins over role and driver defaults. */
export interface ClaudexorTurnTargeting {
  model?: string;
}

/** A crew role as `.postbox/crew.yaml` defines it; only these three fields target a harness. */
export interface ClaudexorRoleDefinition {
  key: string;
  provider?: string | null;
  model?: string | null;
}

const TURN_ROLES: ReadonlySet<string> = new Set([
  'planner',
  'worker',
  'reviewer',
  'qa',
] as const satisfies readonly ProviderTurnRole[]);

/**
 * Per-role `targets` for one driver from crew role definitions (spec 055
 * "Per-harness targeting"): every role routed to `claudexor` with a model keeps
 * it — `agy/gemini-3-pro` picks the harness, a bare model uses the driver's
 * default `harness`. Other roles are ignored and fall back to the driver
 * defaults. An unusable target fails here, at wiring time, not mid-crew.
 */
export function claudexorTargetsFromRoles(
  roles: readonly ClaudexorRoleDefinition[],
  harness?: ClaudexorHarness,
): Partial<Record<ProviderTurnRole, string>> {
  const targets: Partial<Record<ProviderTurnRole, string>> = {};
  for (const role of roles) {
    if (role.provider !== 'claudexor' || !TURN_ROLES.has(role.key)) continue;
    if (typeof role.model !== 'string' || role.model === '') continue;
    parseTarget(role.model, harness);
    targets[role.key as ProviderTurnRole] = role.model;
  }
  return targets;
}

export interface ClaudexorDriverOptions extends ProviderDriverOptions {
  /** Managed daemon (pinned runtime, restart, account pool). */
  manager?: ClaudexorManager;
  /** Explicit loopback daemon origin for tests or specialist hosts. */
  daemonUrl?: string;
  /** Host inside the manager this driver drives; defaults to the manager's default host. */
  targetHostId?: string;
  /** Default harness when `model` carries no `harness/` prefix. */
  harness?: ClaudexorHarness;
  /** Default model; `harness/model` overrides the harness per driver. */
  model?: string;
  /** Per-role `harness/model` targets applied by one driver across a whole crew. */
  targets?: Partial<Record<ProviderTurnRole, string>>;
  /** Run poll interval (default 1s). */
  pollIntervalMs?: number;
  /** Per-request HTTP timeout (default 20s). */
  requestTimeoutMs?: number;
  /** Consecutive poll failures tolerated before the turn fails (default 3). */
  maxDaemonFailures?: number;
  /** How long to wait for the daemon to confirm a cancelled run is terminal (default 30s). */
  cancelConfirmTimeoutMs?: number;
  /** How long to keep looking for a run whose dispatch response was lost (default 2s). */
  uncertainGraceMs?: number;
  /** Injectable for tests; defaults to global fetch. */
  fetch?: typeof fetch;
}

/** The daemon reported a hard subscription limit; `diagnostic` is normalized for the classifier. */
export class ClaudexorQuotaError extends Error {
  constructor(readonly diagnostic: Record<string, unknown>) {
    super('claudexor subscription window exhausted');
    this.name = 'ClaudexorQuotaError';
  }
}

/** The daemon answered a `/v2` call with a non-2xx status that carried no quota body. */
export class DaemonHttpError extends Error {
  constructor(
    readonly status: number,
    method: string,
    path: string,
  ) {
    super(`claudexord ${method} ${path} returned ${status}`);
    this.name = 'DaemonHttpError';
  }
}

/** The daemon answered 2xx with a body that is not JSON: its state is unknown, never "none". */
export class DaemonProtocolError extends Error {
  constructor(method: string, path: string) {
    super(`claudexord ${method} ${path} returned a malformed body`);
    this.name = 'DaemonProtocolError';
  }
}

/** The daemon could not be reached for a request; its runs died with it. */
class DaemonUnavailableError extends Error {
  constructor() {
    super('claudexor turn failed: daemon unavailable');
    this.name = 'DaemonUnavailableError';
  }
}

/**
 * A cancelled or interrupted run could not be confirmed stopped. The daemon
 * worker may still be writing into the worktree, so the slot lease is left
 * `starting` (no stop proof) and the pool refuses to release it until an
 * operator confirms the run has stopped. `runId` is null when the daemon never
 * said whether a dispatched turn became a run at all.
 */
export class ClaudexorRunActiveError extends Error {
  readonly code = 'CLAUDEXOR_RUN_ACTIVE';
  constructor(
    readonly runId: string | null,
    readonly threadId: string | null,
  ) {
    super(
      runId
        ? `claudexor run ${runId} may still be executing; keep the worktree quarantined until it is confirmed terminal`
        : `a turn dispatched to claudexor thread ${threadId} may still have started a run; keep the worktree quarantined until it is confirmed stopped`,
    );
    this.name = 'ClaudexorRunActiveError';
  }
}

/** Normalized view of `GET /v2/runs/:id`; every field is untrusted daemon output. */
interface RunView {
  status: unknown;
  output: unknown;
  error: unknown;
  events: unknown[];
  usage: unknown;
  resetsAt: unknown;
  /** The whole snapshot classified, so a top-level `code` survives projection. */
  quotaDiagnostic?: Record<string, unknown>;
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'canceled', 'error', 'interrupted']);
const SUBSCRIPTION_EXHAUSTED = /\bsubscription_window_exhausted\b/;
const EVENT_BATCH = 512;
const MAX_EVENTS_PER_SNAPSHOT = 100_000;
const MAX_ERROR_BODY_BYTES = 8192;

function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const exhaustedCode = (value: unknown): boolean =>
  typeof value === 'string' && SUBSCRIPTION_EXHAUSTED.test(value);

/**
 * Normalize the one quota shape Claudexor reports natively, wherever it
 * appears: a top-level `code`, a nested `error.code`, an HTTP 429 body, or a
 * failed run snapshot. The supplied reset is preserved — a nested code with a
 * sibling `resetsAt` is one diagnostic, never a guessed cooldown.
 */
export function subscriptionDiagnostic(value: unknown): Record<string, unknown> | null {
  const entry = record(value);
  if (!entry)
    return typeof value === 'string' && SUBSCRIPTION_EXHAUSTED.test(value)
      ? {
          status: 429,
          code: 'subscription_window_exhausted',
          message: 'Claudexor subscription window exhausted',
        }
      : null;
  const nested = record(entry.error);
  const code =
    [entry.code, entry.error_code, entry.type].find(exhaustedCode) ??
    (nested && [nested.code, nested.error_code, nested.type].find(exhaustedCode));
  if (!code && !(typeof entry.error === 'string' && SUBSCRIPTION_EXHAUSTED.test(entry.error)))
    return null;
  const resetAt = (source: Record<string, unknown> | undefined) =>
    source?.resetsAt ?? source?.resets_at ?? source?.reset_at ?? source?.resetAt;
  const resetsAt = resetAt(nested) ?? resetAt(entry);
  return {
    status: 429,
    code: 'subscription_window_exhausted',
    ...(resetsAt === undefined ? {} : { resetsAt }),
    message: 'Claudexor subscription window exhausted',
  };
}

export class ClaudexorDriver implements ProviderDriver {
  readonly id = 'claudexor' as const;
  private readonly options: ClaudexorDriverOptions;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ClaudexorDriverOptions = {}) {
    if (options.manager && options.daemonUrl)
      throw new Error('claudexor driver accepts a manager or a daemon url, not both');
    if (options.daemonUrl !== undefined && !loopbackBaseUrl(options.daemonUrl))
      throw new Error('claudexor daemon url must be a loopback origin');
    this.options = options;
    this.fetchImpl = options.fetch ?? fetch;
  }

  /** The daemon origin, or null when unconfigured or unreachable. */
  async detect(): Promise<string | null> {
    const base = await this.resolveBase();
    return base && (await this.reachable(base)) ? base : null;
  }

  classifyQuotaError(diagnostic: unknown, now?: Date | number): QuotaWindowState | null {
    const subscription = subscriptionDiagnostic(diagnostic);
    return classifyProviderQuota(
      this.id,
      subscription ?? diagnostic,
      now,
      this.options.quotaCooldownMinutes,
      this.options.quotaSoftCeilingPercent,
    );
  }

  /** Per-turn `model` wins, then the role target, then the driver defaults. */
  private targetFor(turn: ProviderTurnRequest): ClaudexorTarget {
    const perTurn = (turn as ClaudexorTurnTargeting).model;
    if (typeof perTurn === 'string' && perTurn !== '')
      return parseTarget(perTurn, this.options.harness);
    const roleTarget = this.options.targets?.[turn.role];
    if (roleTarget) return parseTarget(roleTarget, this.options.harness);
    return parseTarget(this.options.model, this.options.harness);
  }

  async executeTurn(turn: ProviderTurnRequest): Promise<ProviderTurnResult> {
    turn.signal?.throwIfAborted();
    const resume = workerResumeId(turn);
    const target = this.targetFor(turn);
    const [base, cwd] = await Promise.all([this.resolveBase(), checkedCwd(turn.cwd)]);
    if (!base) throw new Error('claudexor daemon unavailable');
    const progress = trackProgress(turn, this.id, this.options.pulseIntervalMs);
    const polling = { failures: 0, cursorSupported: true };
    // What the daemon may be running: a thread, then a run inside it. The run is
    // only uncertain once the turn was actually sent to the daemon.
    const dispatched = { threadId: null as string | null, runId: null as string | null };
    let turnRequested = false;
    let terminal = false;
    // The slot lease is held (`starting`: a provider without a local child, and
    // without a stop proof) for as long as the daemon may write into the
    // worktree, and released exactly once after it provably cannot anymore.
    let leaseHeld = false;
    const releaseLease = () => {
      if (!leaseHeld) return;
      leaseHeld = false;
      turn.recordProcess?.(undefined);
    };
    try {
      turn.signal?.throwIfAborted();
      turn.recordProcess?.('starting');
      leaseHeld = true;
      // Delegated: Postbox owns the worktree; Claudexor only executes inside it.
      const thread = record(
        await this.request(
          base,
          'POST',
          '/v2/threads',
          {
            workspace: 'delegated',
            workspaceRoot: cwd,
            access: isReview(turn) ? 'read-only' : 'workspace-write',
            harness: target.harness,
            ...(target.model ? { model: target.model } : {}),
            role: turn.role,
            ...(resume ? { resumeThreadId: resume } : {}),
          },
          turn.signal,
        ),
      );
      const threadId = sessionId(thread?.id ?? thread?.threadId ?? thread?.thread_id);
      if (!threadId) throw new Error('claudexord did not return a thread id');
      dispatched.threadId = threadId;
      turn.signal?.throwIfAborted();
      turnRequested = true;
      const started = record(
        await this.request(
          base,
          'POST',
          `/v2/threads/${threadId}/turns`,
          { prompt: turn.prompt, role: turn.role },
          turn.signal,
        ),
      );
      const runId = sessionId(started?.runId ?? started?.run_id ?? started?.id);
      if (!runId) throw new Error('claudexord did not return a run id');
      dispatched.runId = runId;

      let cursor = { seq: undefined as number | undefined, unsequenced: 0 };
      for (let first = true; ; first = false) {
        if (!first) await abortableSleep(this.options.pollIntervalMs ?? 1_000, turn.signal);
        const run = await this.poll(base, runId, turn, polling, cursor.seq);
        cursor = this.replay(run, cursor, progress.report);
        const usage = run.usage === undefined ? undefined : usageOf(run.usage);
        if (usage) progress.report({ usage: { sample: usage, mode: 'cumulative' } });
        if (typeof run.status === 'string' && TERMINAL.has(run.status.toLowerCase())) {
          terminal = true;
          turn.signal?.throwIfAborted();
          const session = sessionId(threadId);
          const tokenUsage = progress.tokenUsage;
          if (run.status.toLowerCase() === 'completed') {
            progress.report({ terminal: 'success' });
            releaseLease();
            return {
              kind: 'completed',
              sessionId: session,
              outcome: validatedOutcome(
                this.id,
                turn.role,
                run.output,
                turn.allowNoAction,
                turn.mode,
                turn.coordinationKind,
              ),
              ...(tokenUsage ? { tokenUsage } : {}),
            };
          }
          progress.report({ terminal: 'failure' });
          // The whole snapshot is classified so a nested or top-level code keeps its reset.
          const quota = this.pausedLimit(run.quotaDiagnostic ?? run);
          if (quota) {
            releaseLease();
            return {
              kind: 'quota',
              quota,
              sessionId: session,
              ...(tokenUsage ? { tokenUsage } : {}),
            };
          }
          throw new Error(`claudexor turn failed: ${describeFailure(run)}`);
        }
      }
    } catch (error) {
      if (error instanceof ClaudexorQuotaError) {
        // A hard quota is final for this window: never retried, never downgraded.
        // The daemon refused to run anything, so nothing is left executing.
        progress.report({ terminal: 'failure' });
        const quota = this.pausedLimit(error.diagnostic);
        if (quota) {
          releaseLease();
          const tokenUsage = progress.tokenUsage;
          return {
            kind: 'quota',
            quota,
            sessionId: sessionId(dispatched.threadId ?? ''),
            ...(tokenUsage ? { tokenUsage } : {}),
          };
        }
      }
      // The daemon may still be executing a run inside the worktree: stop it and
      // confirm it is terminal before the slot lease says the worktree is free. A
      // run that already reached a terminal status, or a turn the daemon never
      // received, has nothing left to stop. Anything less than proof leaves the
      // lease `starting`, so the pool refuses to release the slot.
      const active =
        turnRequested && !terminal ? await this.settleInterruptedRun(base, dispatched) : null;
      if (active !== null) throw new ClaudexorRunActiveError(dispatched.runId, dispatched.threadId);
      releaseLease();
      throw error;
    } finally {
      progress.close();
    }
  }

  // ----- internals ---------------------------------------------------------

  /** `paused_limit` with the supplied reset; null when the value is not a subscription limit. */
  private pausedLimit(value: unknown): QuotaWindowState | null {
    const diagnostic = subscriptionDiagnostic(value);
    if (!diagnostic) return null;
    const quota = this.classifyQuotaError(diagnostic);
    if (quota && quota.state === 'paused_limit') return quota;
    const reset = Date.parse(String(diagnostic.resetsAt ?? ''));
    return {
      provider: this.id,
      state: 'paused_limit',
      utilizationPct: null,
      resetsAt: new Date(
        Number.isFinite(reset)
          ? reset
          : Date.now() + (this.options.quotaCooldownMinutes ?? 30) * 60_000,
      ).toISOString(),
      reason: 'Provider usage limit reached',
      updatedAt: new Date().toISOString(),
    };
  }

  private async resolveBase(): Promise<string | null> {
    if (this.options.manager) {
      const hostId = this.options.targetHostId;
      try {
        const url = this.options.manager.isReady(hostId)
          ? this.options.manager.baseUrl(hostId)
          : await this.options.manager.ensureRunning(hostId);
        return url && loopbackBaseUrl(url);
      } catch {
        return null;
      }
    }
    return this.options.daemonUrl ? loopbackBaseUrl(this.options.daemonUrl) : null;
  }

  private async reachable(base: string): Promise<boolean> {
    try {
      const response = await this.fetchImpl(`${base}/v2/handshake`, {
        signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 20_000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * One `/v2` call. The caller's signal (the turn's) and a request timeout are
   * both honoured; a quota body on a non-2xx response is normalized before the
   * body is discarded so dispatch can map it instead of failing generically.
   */
  private async request(
    base: string,
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(this.options.requestTimeoutMs ?? 20_000);
    let response: Response;
    try {
      response = await this.fetchImpl(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      // A cancelled turn surfaces as its abort reason, never as a daemon outage.
      signal?.throwIfAborted();
      // A daemon that is down or restarted mid-request is reported as such, never
      // as a raw transport error.
      throw new DaemonUnavailableError();
    }
    if (!response.ok) {
      const quota = subscriptionDiagnostic(await errorBody(response));
      if (quota) throw new ClaudexorQuotaError(quota);
      throw new DaemonHttpError(response.status, method, path);
    }
    try {
      return await response.json();
    } catch {
      throw new DaemonProtocolError(method, path);
    }
  }

  /** One `GET /v2/runs/:id`; a daemon that keeps failing or drifting ends the turn cleanly. */
  private async poll(
    base: string,
    runId: string,
    turn: ProviderTurnRequest,
    polling: { failures: number; cursorSupported: boolean },
    afterSeq?: number,
  ): Promise<RunView> {
    const runPath = `/v2/runs/${runId}`;
    let path =
      polling.cursorSupported && afterSeq !== undefined
        ? `${runPath}?afterSeq=${encodeURIComponent(afterSeq)}`
        : runPath;
    for (;;) {
      turn.signal?.throwIfAborted();
      let raw: Record<string, unknown> | undefined;
      try {
        raw = record(await this.request(base, 'GET', path, undefined, turn.signal));
      } catch (error) {
        // A hard quota on the poll is final: reported, never retried.
        if (error instanceof ClaudexorQuotaError) throw error;
        turn.signal?.throwIfAborted();
        // Older endpoints may route the raw URL and reject cursor queries.
        // Try the known run path once; a failed fallback still uses the normal
        // failure budget and never proves that the run stopped.
        if (error instanceof DaemonHttpError && error.status === 404 && path !== runPath) {
          path = runPath;
          continue;
        }
        if (++polling.failures >= (this.options.maxDaemonFailures ?? 3))
          throw new DaemonUnavailableError();
        await abortableSleep(this.options.pollIntervalMs ?? 1_000, turn.signal);
        continue;
      }
      // A run envelope must name its status: anything else is drift, not progress,
      // and is bounded exactly like a failed request.
      const status = raw?.status ?? raw?.state;
      if (!raw || typeof status !== 'string') {
        if (++polling.failures >= (this.options.maxDaemonFailures ?? 3))
          throw new Error('claudexor turn failed: daemon returned an invalid run');
        await abortableSleep(this.options.pollIntervalMs ?? 1_000, turn.signal);
        continue;
      }
      polling.failures = 0;
      // Only a valid full-history response confirms compatibility for this turn.
      if (afterSeq !== undefined && path === runPath) polling.cursorSupported = false;
      return {
        status,
        output: raw.output ?? raw.result ?? raw.structuredOutput ?? raw.structured_output,
        error: raw.error ?? raw.failure,
        events: Array.isArray(raw.events) ? raw.events.slice(0, MAX_EVENTS_PER_SNAPSHOT) : [],
        usage: raw.usage,
        resetsAt: raw.resetsAt ?? raw.resets_at ?? raw.reset_at,
        quotaDiagnostic: subscriptionDiagnostic(raw) ?? undefined,
      };
    }
  }

  /**
   * After an interrupted turn, find the run the daemon may still be executing
   * (even when the dispatch response was lost), cancel it, and wait for a
   * terminal status. None of this uses the turn's aborted signal. Resolves to
   * the run that could not be confirmed stopped, `null` run with the thread
   * when the daemon never said whether the dispatched turn became a run, or
   * `null` once nothing is left that can write into the worktree.
   */
  private async settleInterruptedRun(
    base: string,
    dispatched: { threadId: string | null; runId: string | null },
  ): Promise<string | null> {
    let runId = dispatched.runId;
    if (!runId && dispatched.threadId) {
      // The dispatch response may have been lost while the daemon still created
      // the run: only a thread that provably has no run settles the turn.
      const probe = await this.awaitThreadRun(base, dispatched.threadId);
      if (probe === 'uncertain') return dispatched.threadId;
      runId = probe;
      dispatched.runId = runId;
    }
    if (!runId) return null;
    // Ask the daemon to stop the run, then require proof that it stopped.
    await this.request(base, 'POST', `/v2/runs/${runId}/cancel`, {
      reason: 'cancelled',
    }).catch(() => undefined);
    return (await this.confirmTerminal(base, runId)) ? null : runId;
  }

  /**
   * `GET /v2/threads/:id` for up to `uncertainGraceMs`: the active run id once
   * the daemon names one, `` once the thread provably has no run (the thread
   * asked about, answering that it has no run, or 404), `null` when the daemon
   * took the thread with it, and `'uncertain'` for anything else through the
   * whole grace period (5xx, other 4xx, malformed or unrelated bodies). Only
   * `maxDaemonFailures` consecutive transport failures mean the daemon is gone:
   * every answer it gives, even an error status or a malformed body, proves it
   * is up and starts the count over, so interleaved outages never add up to a
   * vanished daemon (exactly like `confirmTerminal`).
   */
  private async awaitThreadRun(base: string, threadId: string): Promise<string | null> {
    const graceUntil = Date.now() + (this.options.uncertainGraceMs ?? 2_000);
    let unreachable = 0;
    // What the latest probe proved: `''` a thread without a run, `'uncertain'` nothing.
    let last: '' | 'uncertain' = 'uncertain';
    for (;;) {
      try {
        const probe = activeRunIdOf(
          await this.request(base, 'GET', `/v2/threads/${threadId}`),
          threadId,
        );
        unreachable = 0;
        if (probe !== '' && probe !== 'uncertain') return probe;
        last = probe;
      } catch (error) {
        // The thread is definitely absent: nothing was dispatched into it.
        if (error instanceof DaemonHttpError && error.status === 404) return '';
        if (error instanceof DaemonUnavailableError) {
          // Only a daemon that stays unreachable took the thread with it.
          if (++unreachable >= (this.options.maxDaemonFailures ?? 3)) return null;
        } else {
          unreachable = 0;
        }
        last = 'uncertain';
      }
      // The dispatch may still be in flight, so a thread without a run is only
      // believed once it stays that way for the whole grace period.
      if (Date.now() >= graceUntil) return last;
      await sleep(this.options.pollIntervalMs ?? 1_000);
    }
  }

  /**
   * True only on proof that the run stopped: a terminal status, a daemon that
   * no longer knows the run (404), or a daemon that stayed unreachable (its run
   * died with it). 5xx, other 4xx, malformed bodies and live statuses are
   * unknown state and keep polling until the deadline.
   */
  private async confirmTerminal(base: string, runId: string): Promise<boolean> {
    const deadline = Date.now() + (this.options.cancelConfirmTimeoutMs ?? 30_000);
    let unreachable = 0;
    while (Date.now() < deadline) {
      try {
        const run = record(await this.request(base, 'GET', `/v2/runs/${runId}`));
        const status = run?.status ?? run?.state;
        if (typeof status === 'string' && TERMINAL.has(status.toLowerCase())) return true;
        unreachable = 0;
      } catch (error) {
        if (error instanceof DaemonHttpError && error.status === 404) return true;
        if (error instanceof DaemonUnavailableError) {
          if (++unreachable >= (this.options.maxDaemonFailures ?? 3)) return true;
        } else {
          unreachable = 0;
        }
      }
      await sleep(this.options.pollIntervalMs ?? 1_000);
    }
    return false;
  }

  /**
   * Report every event newer than `cursor`, in bounded batches through the end.
   * Older daemons may ignore `afterSeq` and repeat their full history. Keep a
   * monotonic sequence high-water mark and ignore duplicates within each snapshot,
   * including when events arrive out of order. Until a sequence is observed,
   * polling uses the full history. Unsequenced events advance by their stable
   * 1-based ordinal; an unchanged snapshot reports nothing.
   */
  private replay(
    run: RunView,
    cursor: { seq: number | undefined; unsequenced: number },
    report: (event: StreamEvent) => void,
  ): { seq: number | undefined; unsequenced: number } {
    const next = { ...cursor };
    const seen = new Set<number>();
    let ordinal = 0;
    for (let offset = 0; offset < run.events.length; offset += EVENT_BATCH) {
      for (const value of run.events.slice(offset, offset + EVENT_BATCH)) {
        const event = record(value);
        if (!event) continue;
        const seq = typeof event.seq === 'number' && Number.isFinite(event.seq) ? event.seq : null;
        if (seq !== null) {
          if ((cursor.seq !== undefined && seq <= cursor.seq) || seen.has(seq)) continue;
          seen.add(seq);
          next.seq = next.seq === undefined ? seq : Math.max(next.seq, seq);
        } else {
          ordinal += 1;
          if (ordinal <= cursor.unsequenced) continue;
          next.unsequenced = ordinal;
        }
        const type = typeof event.type === 'string' ? event.type : '';
        const id = sessionId(event.id ?? event.toolUseId ?? event.step_id) ?? undefined;
        if (/^(?:tool|step)[_-](?:call|start)$/.test(type) || type === 'tool_use') {
          const input = record(event.input);
          report({
            progress: true,
            steps: [
              {
                action: 'start',
                id,
                input: {
                  toolName: typeof event.name === 'string' ? event.name : type,
                  command: input?.command,
                },
              },
            ],
          });
        } else if (
          /^(?:tool|step)[_-](?:result|end|complete)$/.test(type) ||
          type === 'tool_result'
        ) {
          report({ steps: [{ action: 'complete', id }] });
        } else if (type === 'usage' || event.usage !== undefined) {
          // Telemetry never fails a turn: a malformed usage sample is skipped.
          const sample = usageOf(event.usage ?? event);
          if (sample) report({ usage: { sample, mode: 'cumulative' } });
        } else {
          report({ progress: true });
        }
      }
    }
    return next;
  }
}

/** Every field a daemon may use to name the run a thread is executing. */
const THREAD_RUN_FIELDS = [
  'activeRunId',
  'active_run_id',
  'currentRunId',
  'current_run_id',
  'runId',
  'run_id',
] as const;

/**
 * What a `GET /v2/threads/:id` body says about the run the thread `threadId`
 * is executing: the run id once it names a valid one, `''` when the thread
 * provably has none (it is the thread asked about and every run field is absent
 * or null), `'uncertain'` for anything else. A body for another thread, or a
 * present but invalid run reference, is not proof that the worktree is free.
 */
function activeRunIdOf(value: unknown, threadId: string): string | 'uncertain' {
  const thread = record(value);
  if (!thread || sessionId(thread.id ?? thread.threadId ?? thread.thread_id) !== threadId)
    return 'uncertain';
  let runId: string | null = null;
  for (const field of THREAD_RUN_FIELDS) {
    const reference = thread[field];
    if (reference === undefined || reference === null) continue;
    const named = sessionId(reference);
    // Present but unusable: the daemon knows of a run it will not name.
    if (!named) return 'uncertain';
    runId ??= named;
  }
  return runId ?? '';
}

async function errorBody(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(0, MAX_ERROR_BODY_BYTES);
    }
  } catch {
    return undefined;
  }
}

/** Token sample from daemon usage output; undefined when it carries no numbers.
 * Harness usage is Anthropic-shaped (`cache_read_input_tokens` sits outside
 * `input_tokens`), so it is normalized exactly like the Claude driver.
 */
function usageOf(value: unknown) {
  const usage = record(value);
  const cacheRead = finite(usage?.cache_read_input_tokens);
  const cacheCreate = finite(usage?.cache_creation_input_tokens);
  const sample = readTokenUsage(
    usage && (cacheRead !== undefined || cacheCreate !== undefined)
      ? { ...usage, cached_input_tokens: usage.cached_input_tokens ?? cacheRead }
      : value,
  );
  const base = finite(sample?.inputTokens);
  if (!sample || base === undefined || (cacheRead === undefined && cacheCreate === undefined))
    return sample;
  return { ...sample, inputTokens: base + (cacheRead ?? 0) + (cacheCreate ?? 0) };
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function describeFailure(run: RunView): string {
  const error = record(run.error);
  const message =
    (typeof error?.message === 'string' && error.message) ||
    (typeof run.error === 'string' && run.error) ||
    (typeof run.status === 'string' ? run.status : 'unknown error');
  return redactSnippet(message, 200);
}
