import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  isClaudexorHarness,
  loopbackBaseUrl,
  redactSnippet,
  type ClaudexorHarness,
} from '../../domain/credential-plane';
import type { QuotaWindowState } from '../../domain/wave1-types';
import {
  CLAUDEXOR_PROTOCOL_MAJOR,
  resolveClaudexorBearerToken,
  type ClaudexorManager,
} from '../../services/claudexor-manager';
import { classifyProviderQuota } from './quota';
import {
  checkedCwd,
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
 * harnesses. Review turns are dispatched read-only (`mode: 'ask'`,
 * `access: 'readonly'`); planner, worker, and QA turns run with
 * `mode: 'agent'`, `access: 'workspace_write'` (so QA builds/tests can write
 * temp/cache/git-ignored artifacts while `SharedRunner` enforces clean git
 * state afterward); worker rework reuses the sticky thread only when `cwd`,
 * `harness`, `access`, and `role` still match. A `subscription_window_exhausted`
 * diagnostic — on dispatch or on any poll — maps to `kind: 'quota'`
 * (`paused_limit` with the vendor's `resetsAt`).
 */

export interface ClaudexorTarget {
  harness: ClaudexorHarness;
  model: string | null;
}

/** `'agy/gemini-3-pro'` targets a harness and model; a bare harness targets its default model; any other bare model uses `harness`. */
export function parseTarget(model?: string | null, harness?: ClaudexorHarness): ClaudexorTarget {
  if (model) {
    if (isClaudexorHarness(model)) {
      return { harness: model, model: null };
    }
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

/** A turn may carry its own `harness/model` target and reasoning effort; it wins over role and driver defaults. */
export interface ClaudexorTurnTargeting {
  model?: string | null;
  reasoningLevel?: string;
}

/** A crew role as `.postbox/crew.yaml` defines it; only these fields target a harness/effort. */
export interface ClaudexorRoleDefinition {
  key: string;
  provider?: string | null;
  model?: string | null;
  reasoningLevel?: string | null;
}

export interface ClaudexorResolvedTurnTarget {
  role: ProviderTurnRole;
  harness: ClaudexorHarness;
  model: string | null;
  effort: string | null;
  source: 'turn' | 'crew_yaml' | 'role_target' | 'driver_default';
}

const TURN_ROLES: ReadonlySet<string> = new Set([
  'planner',
  'worker',
  'reviewer',
  'qa',
] as const satisfies readonly ProviderTurnRole[]);

const EFFORT_SLUG = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const MAX_CREW_YAML_BYTES = 64 * 1024;

/** Normalize a reasoning level into a valid Claudexor `EffortHint` slug (`low`, `medium`, `high`, `xhigh`, `max`). */
export function normalizeClaudexorEffort(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 32 || !EFFORT_SLUG.test(normalized))
    return null;
  return normalized;
}

function stripVendorPrefix(model: string, prefixes: readonly string[]): string {
  for (const prefix of prefixes) {
    if (model.toLowerCase().startsWith(`${prefix}/`)) {
      return model.slice(prefix.length + 1).trim();
    }
  }
  return model;
}

/**
 * Map a `.postbox/crew.yaml` role definition into a `ClaudexorDriver`
 * `harness/model` target + optional `effort`, supporting both explicit
 * `provider: claudexor` and existing `.postbox/crew.yaml` provider conventions
 * (`acp-antigravity` / `acp-antigravity-cli` -> `agy/<model>`,
 * `pi` `openai/<model>` / `codex` -> `codex/<model>`,
 * `pi` `google-ai-ultra/<model>` / `google/<model>` -> `agy/<model>`,
 * `pi` `anthropic/<model>` / `claude-code` -> `claude/<model>`).
 * Returns `null` when the role defines neither a mappable target nor an effort.
 */
export function mapCrewRoleToClaudexorTarget(
  role: {
    provider?: string | null;
    model?: string | null;
    reasoningLevel?: string | null;
  },
  fallbackHarness?: ClaudexorHarness,
): { target: string | null; effort: string | null } | null {
  const provider = typeof role.provider === 'string' ? role.provider.trim().toLowerCase() : '';
  const rawModel = typeof role.model === 'string' ? role.model.trim() : '';
  const effort = normalizeClaudexorEffort(role.reasoningLevel);

  let target: string | null = null;
  if (provider === 'claudexor') {
    if (rawModel) {
      try {
        const parsed = parseTarget(rawModel, fallbackHarness);
        target = `${parsed.harness}/${parsed.model ?? ''}`;
      } catch {
        target = null;
      }
    } else if (isClaudexorHarness(fallbackHarness)) {
      target = `${fallbackHarness}/`;
    }
  } else if (
    provider === 'acp-antigravity' ||
    provider === 'acp-antigravity-cli' ||
    provider === 'agy' ||
    provider === 'antigravity'
  ) {
    const clean = rawModel
      ? stripVendorPrefix(rawModel, [
          'agy',
          'google-ai-ultra',
          'google-antigravity',
          'antigravity',
          'google',
        ])
      : '';
    target = `agy/${clean}`;
  } else if (provider === 'codex') {
    const clean = rawModel ? stripVendorPrefix(rawModel, ['codex', 'openai-codex', 'openai']) : '';
    target = `codex/${clean}`;
  } else if (provider === 'claude-code' || provider === 'claude') {
    const clean = rawModel ? stripVendorPrefix(rawModel, ['claude', 'anthropic']) : '';
    target = `claude/${clean}`;
  } else if (provider === 'pi' || provider === '') {
    if (rawModel.includes('/')) {
      const slash = rawModel.indexOf('/');
      const vendor = rawModel.slice(0, slash).toLowerCase();
      const modelName = rawModel.slice(slash + 1).trim();
      if (vendor === 'openai' || vendor === 'openai-codex' || vendor === 'codex') {
        target = `codex/${modelName}`;
      } else if (
        vendor === 'google-ai-ultra' ||
        vendor === 'google' ||
        vendor === 'google-antigravity' ||
        vendor === 'antigravity' ||
        vendor === 'agy'
      ) {
        target = `agy/${modelName}`;
      } else if (vendor === 'anthropic' || vendor === 'claude') {
        target = `claude/${modelName}`;
      }
    } else if (rawModel && provider === '') {
      if (/^gemini(?:$|[-_0-9a-z.])/i.test(rawModel)) {
        target = `agy/${rawModel}`;
      } else if (/^(?:gpt|o[134])(?:$|[-_0-9a-z.])/i.test(rawModel)) {
        target = `codex/${rawModel}`;
      } else if (/^claude(?:$|[-_0-9a-z.])/i.test(rawModel)) {
        target = `claude/${rawModel}`;
      } else if (isClaudexorHarness(fallbackHarness)) {
        target = `${fallbackHarness}/${rawModel}`;
      }
    }
  }

  if (target === null && effort === null) return null;
  return { target, effort };
}

function isShellCapableQaHarness(harness: ClaudexorHarness): harness is 'codex' | 'claude' {
  return harness === 'codex' || harness === 'claude';
}

function defaultQaHarness(fallbackHarness?: ClaudexorHarness): 'codex' | 'claude' {
  return fallbackHarness === 'claude' ? 'claude' : 'codex';
}

function isShellCapableQaTarget(
  target: string | null | undefined,
  fallbackHarness?: ClaudexorHarness,
): target is string {
  if (!target) return false;
  try {
    return isShellCapableQaHarness(parseTarget(target, fallbackHarness).harness);
  } catch {
    return false;
  }
}

function mapCrewRoleRecord(
  rolePatch: Record<string, unknown> | undefined,
  fallbackHarness?: ClaudexorHarness,
): { target: string | null; effort: string | null } | null {
  if (!rolePatch) return null;
  return mapCrewRoleToClaudexorTarget(
    {
      provider: typeof rolePatch.provider === 'string' ? rolePatch.provider : null,
      model: typeof rolePatch.model === 'string' ? rolePatch.model : null,
      reasoningLevel:
        typeof rolePatch.reasoningLevel === 'string' ? rolePatch.reasoningLevel : null,
    },
    fallbackHarness,
  );
}

/**
 * Safely read `<worktree>/.postbox/crew.yaml` without following symlinks and
 * resolve the target/effort for `role`. For `reviewer` and `qa`, never routes
 * to `agy` (whose `readonly` `permission_deny` confinement blocks `run_command`
 * shell invocations — `git diff`, `git log`, `git grep`, and directory listing
 * for `reviewer`, as well as command execution for QA `commandEvidence`):
 * - For `reviewer`: prefers `roles.reviewer` when mapped to `codex` or `claude`,
 *   else falls back to `roles.worker`, then `roles.qa` when shell-capable
 *   (preserving `reviewerMapped?.effort` when set), else `codex` (`claude` when
 *   `fallbackHarness === 'claude'`).
 * - For `qa`: prefers `roles.qa`, then `roles.reviewer`, then `roles.worker`
 *   when mapped to `codex` or `claude`, falling back to `codex` (or `claude`
 *   when `fallbackHarness === 'claude'`).
 * Never throws when `.postbox/crew.yaml` is absent, symlinked, or malformed so
 * FR-001 fallback to runner/driver defaults always succeeds.
 */
export async function readWorktreeCrewRoleTarget(
  worktreePath: string,
  role: ProviderTurnRole,
  fallbackHarness?: ClaudexorHarness,
): Promise<{ target: string | null; effort: string | null } | null> {
  const postboxDir = join(worktreePath, '.postbox');
  try {
    const dirStat = await lstat(postboxDir);
    if (!dirStat.isDirectory()) return null;
  } catch {
    return null;
  }
  const crewFile = join(postboxDir, 'crew.yaml');
  let rawText: string;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const fileStat = await lstat(crewFile);
    if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > MAX_CREW_YAML_BYTES)
      return null;
    handle = await open(crewFile, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const openedStat = await handle.stat();
    if (
      !openedStat.isFile() ||
      openedStat.ino !== fileStat.ino ||
      openedStat.size === 0 ||
      openedStat.size > MAX_CREW_YAML_BYTES
    )
      return null;
    rawText = await handle.readFile({ encoding: 'utf8' });
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(rawText);
  } catch {
    return null;
  }
  const root = record(parsed);
  const roles = record(root?.roles);
  if (!roles) return null;
  if (role !== 'qa' && role !== 'reviewer') {
    return mapCrewRoleRecord(record(roles[role]), fallbackHarness);
  }

  const qaMapped = mapCrewRoleRecord(record(roles.qa), fallbackHarness);
  const reviewerMapped = mapCrewRoleRecord(record(roles.reviewer), fallbackHarness);
  const workerMapped = mapCrewRoleRecord(record(roles.worker), fallbackHarness);

  if (role === 'reviewer') {
    if (isShellCapableQaTarget(reviewerMapped?.target, fallbackHarness)) {
      return reviewerMapped;
    }
    if (isShellCapableQaTarget(workerMapped?.target, fallbackHarness)) {
      return {
        target: workerMapped.target,
        effort: reviewerMapped?.effort ?? workerMapped.effort,
      };
    }
    if (isShellCapableQaTarget(qaMapped?.target, fallbackHarness)) {
      return {
        target: qaMapped.target,
        effort: reviewerMapped?.effort ?? qaMapped.effort,
      };
    }
    if (!reviewerMapped && !workerMapped && !qaMapped) return null;
    const effort = reviewerMapped?.effort ?? workerMapped?.effort ?? qaMapped?.effort ?? null;
    return { target: defaultQaHarness(fallbackHarness), effort };
  }

  if (isShellCapableQaTarget(qaMapped?.target, fallbackHarness)) {
    return qaMapped;
  }
  const qaEffortOverride = qaMapped?.target === null ? qaMapped.effort : null;
  if (isShellCapableQaTarget(reviewerMapped?.target, fallbackHarness)) {
    return {
      target: reviewerMapped.target,
      effort: qaEffortOverride ?? reviewerMapped.effort,
    };
  }
  if (isShellCapableQaTarget(workerMapped?.target, fallbackHarness)) {
    return {
      target: workerMapped.target,
      effort: qaEffortOverride ?? workerMapped.effort,
    };
  }
  if (!qaMapped && !reviewerMapped && !workerMapped) return null;
  const effort = qaMapped?.effort ?? reviewerMapped?.effort ?? workerMapped?.effort ?? null;
  return { target: defaultQaHarness(fallbackHarness), effort };
}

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
  /** Optional explicit bearer token file (`POSTBOX_CLAUDEXOR_TOKEN_FILE`). */
  tokenFile?: string;
  /** Optional `CLAUDEXOR_CONFIG_DIR` for daemon token discovery in attach mode. */
  configDir?: string;
  /** Read `<cwd>/.postbox/crew.yaml` per turn before falling back to driver defaults. */
  readCrewYaml?: boolean;
  /** Observer invoked once per turn with the active `harness/model` + `effort` (secret-free). */
  onTurnTarget?: (resolved: ClaudexorResolvedTurnTarget) => void;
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

type ThreadAccess = 'readonly' | 'workspace_write';

function isReadonly(turn: ProviderTurnRequest): boolean {
  return turn.role === 'reviewer';
}

interface TrackedThread {
  cwd: string;
  harness: ClaudexorHarness;
  access: ThreadAccess;
  role: ProviderTurnRole;
  busy: boolean;
  lastRunId: string | null;
}

const TERMINAL_SUCCESS = new Set(['completed', 'succeeded']);
const TERMINAL = new Set([
  'completed',
  'succeeded',
  'failed',
  'cancelled',
  'canceled',
  'error',
  'interrupted',
]);
const SUBSCRIPTION_EXHAUSTED = /\b(?:subscription_window_exhausted|credential_pool_exhausted)\b/;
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

function normalizeThreadAccess(value: unknown): ThreadAccess | null {
  if (value === 'readonly' || value === 'read-only') return 'readonly';
  if (value === 'workspace_write' || value === 'workspace-write') return 'workspace_write';
  return null;
}

function summaryUsage(
  summary: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!summary) return undefined;
  const inputTokens = finite(summary.inputTokens ?? summary.input_tokens);
  const outputTokens = finite(summary.outputTokens ?? summary.output_tokens);
  const cachedInputTokens = finite(summary.cachedInputTokens ?? summary.cached_input_tokens);
  if (inputTokens === undefined && outputTokens === undefined && cachedInputTokens === undefined)
    return undefined;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
  };
}

/**
 * Normalize the quota shape Claudexor reports natively, wherever it appears:
 * a top-level `code`, a nested `error.code` / `failure.code` / `summary.failure.code`,
 * an HTTP 429 body, or a failed `ControlRunDetail` snapshot. The supplied reset
 * is preserved — a nested code with a sibling `resetsAt` is one diagnostic,
 * never a guessed cooldown.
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
  const nestedError = record(entry.error);
  const nestedFailure = record(entry.failure);
  const summary = record(entry.summary);
  const summaryFailure = record(summary?.failure) ?? record(summary?.error);
  const code =
    [entry.code, entry.error_code, entry.type].find(exhaustedCode) ??
    (nestedError &&
      [nestedError.code, nestedError.error_code, nestedError.type].find(exhaustedCode)) ??
    (nestedFailure &&
      [nestedFailure.code, nestedFailure.error_code, nestedFailure.type].find(exhaustedCode)) ??
    (summaryFailure &&
      [summaryFailure.code, summaryFailure.error_code, summaryFailure.type].find(exhaustedCode));
  const stringFailure =
    (typeof entry.error === 'string' && SUBSCRIPTION_EXHAUSTED.test(entry.error)) ||
    (typeof entry.failure === 'string' && SUBSCRIPTION_EXHAUSTED.test(entry.failure));
  if (!code && !stringFailure) return null;
  const resetAt = (source: Record<string, unknown> | undefined) =>
    source?.resetsAt ?? source?.resets_at ?? source?.reset_at ?? source?.resetAt;
  const resetsAt =
    resetAt(nestedError) ??
    resetAt(nestedFailure) ??
    resetAt(summaryFailure) ??
    resetAt(summary) ??
    resetAt(entry);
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
  private readonly customFetch: boolean;
  private readonly threads = new Map<string, TrackedThread>();

  constructor(options: ClaudexorDriverOptions = {}) {
    if (options.manager && options.daemonUrl)
      throw new Error('claudexor driver accepts a manager or a daemon url, not both');
    if (options.daemonUrl !== undefined && !loopbackBaseUrl(options.daemonUrl))
      throw new Error('claudexor daemon url must be a loopback origin');
    this.options = options;
    this.fetchImpl = options.fetch ?? fetch;
    this.customFetch = options.fetch !== undefined;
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

  /**
   * Per-turn `model` wins, then `<cwd>/.postbox/crew.yaml` (when `readCrewYaml`
   * is enabled), then per-role `targets`, then the driver defaults (FR-001).
   */
  private async resolveTurnTarget(
    turn: ProviderTurnRequest,
    cwd: string,
  ): Promise<ClaudexorResolvedTurnTarget> {
    const turnTargeting = turn as ClaudexorTurnTargeting;
    const perTurnModel =
      typeof turnTargeting.model === 'string' && turnTargeting.model.trim() !== ''
        ? turnTargeting.model.trim()
        : null;
    const perTurnEffort = normalizeClaudexorEffort(turnTargeting.reasoningLevel);
    if (perTurnModel) {
      const target = parseTarget(perTurnModel, this.options.harness);
      if (turn.role !== 'qa' || isShellCapableQaHarness(target.harness)) {
        return {
          role: turn.role,
          harness: target.harness,
          model: target.model,
          effort: perTurnEffort,
          source: 'turn',
        };
      }
    }

    let crewEffort: string | null = null;
    if (this.options.readCrewYaml ?? !this.customFetch) {
      const crew = await readWorktreeCrewRoleTarget(cwd, turn.role, this.options.harness);
      if (crew) {
        crewEffort = crew.effort;
        if (crew.target) {
          const target = parseTarget(crew.target, this.options.harness);
          if (
            (turn.role !== 'qa' && turn.role !== 'reviewer') ||
            isShellCapableQaHarness(target.harness)
          ) {
            return {
              role: turn.role,
              harness: target.harness,
              model: target.model,
              effort: perTurnEffort ?? crewEffort,
              source: 'crew_yaml',
            };
          }
        }
      }
    }

    if (turn.role === 'qa') {
      for (const candidate of [
        this.options.targets?.qa,
        this.options.targets?.reviewer,
        this.options.targets?.worker,
      ]) {
        if (!candidate) continue;
        const target = parseTarget(candidate, this.options.harness);
        if (isShellCapableQaHarness(target.harness)) {
          return {
            role: turn.role,
            harness: target.harness,
            model: target.model,
            effort: perTurnEffort ?? crewEffort,
            source: 'role_target',
          };
        }
      }
    } else {
      const roleTarget = this.options.targets?.[turn.role];
      if (roleTarget) {
        const target = parseTarget(roleTarget, this.options.harness);
        return {
          role: turn.role,
          harness: target.harness,
          model: target.model,
          effort: perTurnEffort ?? crewEffort,
          source: 'role_target',
        };
      }
    }

    if (!perTurnModel || this.options.model !== undefined || this.options.harness !== undefined) {
      const target = parseTarget(this.options.model, this.options.harness);
      if (turn.role === 'qa' && !isShellCapableQaHarness(target.harness)) {
        return {
          role: turn.role,
          harness: defaultQaHarness(this.options.harness),
          model: null,
          effort: perTurnEffort ?? crewEffort,
          source: 'driver_default',
        };
      }
      return {
        role: turn.role,
        harness: target.harness,
        model: target.model,
        effort: perTurnEffort ?? crewEffort,
        source: 'driver_default',
      };
    }

    return {
      role: turn.role,
      harness: 'codex',
      model: null,
      effort: perTurnEffort ?? crewEffort,
      source: 'driver_default',
    };
  }

  async executeTurn(turn: ProviderTurnRequest): Promise<ProviderTurnResult> {
    turn.signal?.throwIfAborted();
    const resume = workerResumeId(turn);
    // When `readCrewYaml` is not enabled, validate target upfront before touching the daemon.
    if (!(this.options.readCrewYaml ?? !this.customFetch)) {
      await this.resolveTurnTarget(turn, turn.cwd);
    }
    const [base, cwd] = await Promise.all([this.resolveBase(), checkedCwd(turn.cwd)]);
    const resolved = await this.resolveTurnTarget(turn, cwd);
    this.options.onTurnTarget?.(resolved);
    if (!base) throw new Error('claudexor daemon unavailable');
    const readonlyTurn = isReadonly(turn);
    const expectedAccess: ThreadAccess = readonlyTurn ? 'readonly' : 'workspace_write';
    const expectedMode = readonlyTurn ? 'ask' : 'agent';
    const progress = trackProgress(turn, this.id, this.options.pulseIntervalMs);
    const polling = { failures: 0, cursorSupported: true };
    // What the daemon may be running: a thread, then a run inside it. The run is
    // only uncertain once the turn was actually sent to the daemon.
    const dispatched = {
      threadId: null as string | null,
      runId: null as string | null,
      previousRunId: null as string | null,
    };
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

      let threadId: string | null = null;
      if (resume) {
        const check = await this.canReuseThread(
          base,
          resume,
          cwd,
          resolved.harness,
          expectedAccess,
          turn.role,
          turn.signal,
        );
        if (check.reusable) {
          threadId = resume;
          dispatched.previousRunId = check.previousRunId;
        }
      }

      if (!threadId) {
        // Delegated: Postbox owns the worktree; Claudexor executes directly inside it.
        const thread = record(
          await this.request(
            base,
            'POST',
            '/v2/threads',
            {
              scope: { kind: 'project', root: cwd },
              mode: expectedMode,
              workspace: 'delegated',
              workspaceRoot: cwd,
              primaryHarness: resolved.harness,
              eligibleHarnesses: [resolved.harness],
              access: expectedAccess,
            },
            turn.signal,
          ),
        );
        const nestedThread = record(thread?.thread);
        threadId = sessionId(
          thread?.id ?? thread?.threadId ?? thread?.thread_id ?? nestedThread?.id,
        );
        if (!threadId) throw new Error('claudexord did not return a thread id');
      }

      dispatched.threadId = threadId;
      this.threads.set(threadId, {
        cwd,
        harness: resolved.harness,
        access: expectedAccess,
        role: turn.role,
        busy: true,
        lastRunId: dispatched.previousRunId,
      });

      turn.signal?.throwIfAborted();
      turnRequested = true;
      const started = record(
        await this.request(
          base,
          'POST',
          `/v2/threads/${threadId}/turns`,
          {
            prompt: turn.prompt,
            mode: expectedMode,
            primaryHarness: resolved.harness,
            ...(resolved.model ? { model: resolved.model } : {}),
            ...(resolved.effort ? { effort: resolved.effort } : {}),
          },
          turn.signal,
        ),
      );
      let runId = sessionId(
        started?.runId ?? started?.run_id ?? record(started?.run)?.id ?? started?.id,
      );
      const queuedTurnId =
        !runId && typeof started?.state === 'string'
          ? sessionId(started.turnId ?? started.turn_id)
          : null;
      if (!runId && queuedTurnId) {
        runId = await this.awaitQueuedTurnRunId(
          base,
          threadId,
          queuedTurnId,
          dispatched.previousRunId,
          turn.signal,
          polling,
        );
      }
      if (!runId) throw new Error('claudexord did not return a run id');
      dispatched.runId = runId;
      const tracked = this.threads.get(threadId);
      if (tracked) tracked.lastRunId = runId;

      let cursor = { seq: undefined as number | undefined, unsequenced: 0 };
      for (let first = true; ; first = false) {
        if (!first) await abortableSleep(this.options.pollIntervalMs ?? 1_000, turn.signal);
        const run = await this.poll(base, runId, turn, polling, cursor.seq);
        cursor = this.replay(run, cursor, progress.report);
        const usage = run.usage === undefined ? undefined : usageOf(run.usage);
        if (usage) progress.report({ usage: { sample: usage, mode: 'cumulative' } });
        const statusLower = typeof run.status === 'string' ? run.status.toLowerCase() : '';
        if (statusLower && TERMINAL.has(statusLower)) {
          terminal = true;
          const settledThread = this.threads.get(threadId);
          if (settledThread) settledThread.busy = false;
          turn.signal?.throwIfAborted();
          const session = sessionId(threadId);
          const tokenUsage = progress.tokenUsage;
          if (TERMINAL_SUCCESS.has(statusLower)) {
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
        if (dispatched.threadId) {
          const tracked = this.threads.get(dispatched.threadId);
          if (tracked) tracked.busy = false;
        }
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
      if (dispatched.threadId) {
        const tracked = this.threads.get(dispatched.threadId);
        if (tracked) tracked.busy = false;
      }
      releaseLease();
      throw error;
    } finally {
      progress.close();
    }
  }

  // ----- internals ---------------------------------------------------------

  private bearerToken(base: string): string | null {
    if (this.options.manager) {
      return this.options.manager.bearerToken(this.options.targetHostId);
    }
    return resolveClaudexorBearerToken({
      tokenFile: this.options.tokenFile,
      configDir: this.options.configDir,
      baseUrl: base,
      allowDefaultHome: !this.customFetch,
    });
  }

  private daemonHeaders(base: string, method: string, path: string): Record<string, string> {
    const token = this.bearerToken(base);
    return {
      'content-type': 'application/json',
      'x-claudexor-protocol-major': String(CLAUDEXOR_PROTOCOL_MAJOR),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method === 'POST' && path !== '/v2/handshake' ? { 'idempotency-key': randomUUID() } : {}),
    };
  }

  /**
   * Check whether `resumeThreadId` can safely run the next turn without leaking
   * across worktrees, harnesses, or readonly/write access modes.
   */
  private async canReuseThread(
    base: string,
    resumeThreadId: string,
    cwd: string,
    harness: ClaudexorHarness,
    access: ThreadAccess,
    role: ProviderTurnRole,
    signal: AbortSignal | undefined,
  ): Promise<{ reusable: boolean; previousRunId: string | null }> {
    const known = this.threads.get(resumeThreadId);
    if (known) {
      if (
        known.busy ||
        known.cwd !== cwd ||
        known.harness !== harness ||
        known.access !== access ||
        known.role !== role
      ) {
        return { reusable: false, previousRunId: null };
      }
      return { reusable: true, previousRunId: known.lastRunId };
    }

    let raw: unknown;
    try {
      raw = await this.request(base, 'GET', `/v2/threads/${resumeThreadId}`, undefined, signal);
    } catch (error) {
      if (error instanceof DaemonHttpError && error.status === 404) {
        return { reusable: false, previousRunId: null };
      }
      throw error;
    }
    const root = record(raw);
    const threadObj = record(root?.thread) ?? root;
    if (
      !threadObj ||
      sessionId(threadObj.id ?? threadObj.threadId ?? threadObj.thread_id) !== resumeThreadId
    ) {
      return { reusable: false, previousRunId: null };
    }
    if (threadObj.state === 'trashed') return { reusable: false, previousRunId: null };
    if (typeof threadObj.workspaceRoot === 'string' && threadObj.workspaceRoot !== cwd)
      return { reusable: false, previousRunId: null };
    const threadHarness = threadObj.primaryHarness ?? threadObj.harness;
    if (typeof threadHarness === 'string' && threadHarness !== harness)
      return { reusable: false, previousRunId: null };
    if (
      typeof threadObj.access === 'string' &&
      normalizeThreadAccess(threadObj.access) !== access
    ) {
      return { reusable: false, previousRunId: null };
    }
    if (threadObj.activeRunId !== undefined && threadObj.activeRunId !== null) {
      return { reusable: false, previousRunId: null };
    }
    const headRunId = sessionId(threadObj.headRunId ?? threadObj.head_run_id);
    if (headRunId) {
      try {
        const headRun = record(
          await this.request(base, 'GET', `/v2/runs/${headRunId}`, undefined, signal),
        );
        const headSummary = record(headRun?.summary);
        const headStatus =
          headRun?.status ?? headRun?.state ?? headSummary?.state ?? headSummary?.status;
        if (typeof headStatus !== 'string' || !TERMINAL.has(headStatus.toLowerCase())) {
          return { reusable: false, previousRunId: null };
        }
      } catch (error) {
        if (!(error instanceof DaemonHttpError && error.status === 404)) throw error;
      }
    }
    return { reusable: true, previousRunId: headRunId };
  }

  private async awaitQueuedTurnRunId(
    base: string,
    threadId: string,
    turnId: string,
    previousRunId: string | null,
    signal: AbortSignal | undefined,
    polling: { failures: number },
  ): Promise<string> {
    for (;;) {
      await abortableSleep(this.options.pollIntervalMs ?? 1_000, signal);
      try {
        const detail = record(
          await this.request(base, 'GET', `/v2/threads/${threadId}`, undefined, signal),
        );
        polling.failures = 0;
        if (Array.isArray(detail?.turns)) {
          for (const item of detail.turns) {
            const turnObj = record(item);
            if (turnObj && sessionId(turnObj.id) === turnId) {
              const allocated = sessionId(turnObj.runId ?? turnObj.run_id);
              if (allocated) return allocated;
            }
          }
        }
        const probe = activeRunIdOf(detail, threadId, previousRunId);
        if (probe !== '' && probe !== 'uncertain') return probe;
      } catch (error) {
        if (error instanceof ClaudexorQuotaError) throw error;
        signal?.throwIfAborted();
        if (++polling.failures >= (this.options.maxDaemonFailures ?? 3))
          throw new DaemonUnavailableError();
      }
    }
  }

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
        method: 'POST',
        headers: this.daemonHeaders(base, 'POST', '/v2/handshake'),
        body: JSON.stringify({ protocolMajor: CLAUDEXOR_PROTOCOL_MAJOR, client: 'postbox' }),
        signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 20_000),
      });
      if (!response.ok) return false;
      const payload = record(await response.json().catch(() => undefined));
      return payload?.compatible !== false;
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
        headers: this.daemonHeaders(base, method, path),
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
        // Endpoints that reject cursor queries (404/400) fall back once to the bare run path.
        if (
          error instanceof DaemonHttpError &&
          (error.status === 404 || error.status === 400) &&
          path !== runPath
        ) {
          path = runPath;
          continue;
        }
        if (++polling.failures >= (this.options.maxDaemonFailures ?? 3))
          throw new DaemonUnavailableError();
        await abortableSleep(this.options.pollIntervalMs ?? 1_000, turn.signal);
        continue;
      }
      const summary = record(raw?.summary);
      // A run envelope must name its status: anything else is drift, not progress,
      // and is bounded exactly like a failed request.
      const status = raw?.status ?? raw?.state ?? summary?.state ?? summary?.status;
      if (!raw || typeof status !== 'string') {
        if (++polling.failures >= (this.options.maxDaemonFailures ?? 3))
          throw new Error('claudexor turn failed: daemon returned an invalid run');
        await abortableSleep(this.options.pollIntervalMs ?? 1_000, turn.signal);
        continue;
      }
      polling.failures = 0;
      // Only a valid full-history response confirms compatibility for this turn.
      if (afterSeq !== undefined && path === runPath) polling.cursorSupported = false;
      const primaryOutput = record(raw.primaryOutput);
      const rawEvents =
        Array.isArray(raw.events) && raw.events.length > 0
          ? raw.events
          : Array.isArray(raw.timeline) && raw.timeline.length > 0
            ? raw.timeline
            : Array.isArray(raw.events)
              ? raw.events
              : [];
      const error = raw.error ?? raw.failure ?? summary?.failure ?? summary?.error;
      const errorRec = record(error);
      return {
        status,
        output:
          raw.output ??
          raw.result ??
          raw.structuredOutput ??
          raw.structured_output ??
          primaryOutput?.text ??
          raw.finalSummary,
        error,
        events: rawEvents.slice(0, MAX_EVENTS_PER_SNAPSHOT),
        usage: raw.usage ?? summaryUsage(summary),
        resetsAt:
          raw.resetsAt ??
          raw.resets_at ??
          raw.reset_at ??
          errorRec?.resetsAt ??
          errorRec?.resets_at ??
          summary?.resetsAt ??
          summary?.resets_at,
        quotaDiagnostic: subscriptionDiagnostic(raw) ?? undefined,
      };
    }
  }

  /**
   * After an interrupted turn, find the run the daemon may still be executing
   * (even when the dispatch response was lost), cancel it via
   * `POST /v2/runs/:runId/control`, and wait for a terminal status. None of this
   * uses the turn's aborted signal.
   */
  private async settleInterruptedRun(
    base: string,
    dispatched: { threadId: string | null; runId: string | null; previousRunId?: string | null },
  ): Promise<string | null> {
    let runId = dispatched.runId;
    if (!runId && dispatched.threadId) {
      // The dispatch response may have been lost while the daemon still created
      // the run: only a thread that provably has no new run settles the turn.
      const probe = await this.awaitThreadRun(
        base,
        dispatched.threadId,
        dispatched.previousRunId ?? null,
      );
      if (probe === 'uncertain') return dispatched.threadId;
      runId = probe;
      dispatched.runId = runId;
    }
    if (!runId) return null;
    // Ask the daemon to stop the run (`/v2/runs/:id/control`), then require proof that it stopped.
    await this.request(base, 'POST', `/v2/runs/${runId}/control`, {
      control: { kind: 'cancel', reason: 'cancelled' },
    }).catch(() => undefined);
    return (await this.confirmTerminal(base, runId)) ? null : runId;
  }

  /**
   * `GET /v2/threads/:id` for up to `uncertainGraceMs`: the active run id once
   * the daemon names one, `''` once the thread provably has no new run, `null`
   * when the daemon took the thread with it, and `'uncertain'` for anything else.
   */
  private async awaitThreadRun(
    base: string,
    threadId: string,
    previousRunId: string | null = null,
  ): Promise<string | null> {
    const graceUntil = Date.now() + (this.options.uncertainGraceMs ?? 2_000);
    let unreachable = 0;
    // What the latest probe proved: `''` a thread without a run, `'uncertain'` nothing.
    let last: '' | 'uncertain' = 'uncertain';
    for (;;) {
      try {
        const probe = activeRunIdOf(
          await this.request(base, 'GET', `/v2/threads/${threadId}`),
          threadId,
          previousRunId,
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
        const summary = record(run?.summary);
        const status = run?.status ?? run?.state ?? summary?.state ?? summary?.status;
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
   * Supports both sequenced delta events and unsequenced `ControlTimelineEvent`
   * histories returned by `claudexord` v6.12.0.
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
        const harnessType =
          typeof event.harnessEventType === 'string' ? event.harnessEventType : '';
        const toolName =
          typeof event.toolName === 'string' && event.toolName.length > 0
            ? event.toolName
            : typeof event.name === 'string' && event.name.length > 0
              ? event.name
              : undefined;
        const id = sessionId(event.id ?? event.toolUseId ?? event.step_id) ?? undefined;
        if (
          /^(?:tool|step)[._-](?:call|start)$/.test(type) ||
          type === 'tool_use' ||
          harnessType === 'tool_call' ||
          harnessType === 'file_change' ||
          (toolName !== undefined && harnessType !== 'tool_result')
        ) {
          const input = record(event.input);
          const target = typeof event.target === 'string' ? event.target : undefined;
          report({
            progress: true,
            steps: [
              {
                action: 'start',
                id,
                input: {
                  toolName: toolName ?? (harnessType || type),
                  command: input?.command ?? target,
                },
              },
            ],
          });
        } else if (
          /^(?:tool|step)[._-](?:result|end|complete)$/.test(type) ||
          type === 'tool_result' ||
          harnessType === 'tool_result'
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
  'headRunId',
  'head_run_id',
  'runId',
  'run_id',
] as const;

/**
 * What a `GET /v2/threads/:id` body says about the run the thread `threadId`
 * is executing: the run id once it names a valid one newer than `previousRunId`,
 * `''` when the thread provably has no new run, `'uncertain'` for anything else.
 * Supports both v6.12.0 `ControlThreadDetail` (`{ thread: { id, headRunId }, turns }`)
 * and flat `{ id, activeRunId }` payloads.
 */
function activeRunIdOf(
  value: unknown,
  threadId: string,
  previousRunId: string | null = null,
): string | 'uncertain' {
  const root = record(value);
  const thread = record(root?.thread) ?? root;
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
  if (!runId && Array.isArray(root?.turns) && root.turns.length > 0) {
    const latestTurn = record(root.turns.at(-1));
    const turnRunRef = latestTurn?.runId ?? latestTurn?.run_id;
    if (turnRunRef !== undefined && turnRunRef !== null) {
      const named = sessionId(turnRunRef);
      if (!named) return 'uncertain';
      runId = named;
    }
  }
  if (runId && previousRunId && runId === previousRunId) return '';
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
    (typeof error?.safeMessage === 'string' && error.safeMessage) ||
    (typeof error?.message === 'string' && error.message) ||
    (typeof run.error === 'string' && run.error) ||
    (typeof run.status === 'string' ? run.status : 'unknown error');
  return redactSnippet(message, 200);
}
