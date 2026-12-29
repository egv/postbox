import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import { plannerCoordinationResponseSchema } from '../../contracts/pact-contracts';
import { conforms } from '../../contracts/validation';
import { accumulateTokenUsage, StepRingBuffer } from '../../domain/step-telemetry';
import type { NativeStepInput, TokenUsageSample } from '../../domain/step-telemetry';
import type {
  ProviderDriverId,
  QuotaWindowState,
  SlotProgressPhase,
  TurnTokenUsage,
} from '../../domain/wave1-types';
import { classifyProviderQuota } from './quota';
import type {
  ProviderDriver,
  ProviderDriverOptions,
  ProviderTurnRequest,
  ProviderTurnResult,
} from './types';

const windows = process.platform === 'win32';
const MAX_FRAME = 2 * 1024 * 1024;
const STDERR_LIMIT = 32 * 1024;
const shortId = /^[\w][\w.-]{0,199}$/;

function searchPath(): string[] {
  return (process.env.PATH ?? (windows ? '' : '/usr/bin:/bin'))
    .split(delimiter)
    .map((part) => (windows ? part.replace(/^"(.*)"$/, '$1') : part))
    .filter(isAbsolute);
}

export async function findExecutable(name: string, override?: string): Promise<string | null> {
  const names = windows ? [`${name}.exe`, `${name}.com`] : [name];
  const candidates =
    override === undefined
      ? searchPath().flatMap((directory) => names.map((file) => join(directory, file)))
      : [override];
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue;
    try {
      const path = await realpath(candidate);
      if (windows && !['.exe', '.com'].includes(extname(path).toLowerCase())) continue;
      if (!(await stat(path)).isFile()) continue;
      await access(path, constants.X_OK);
      return path;
    } catch {
      // A missing or non-executable candidate is skipped.
    }
  }
  return null;
}

const environmentKeys = [
  'HOME',
  'USER',
  'LOGNAME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
];
/**
 * Per-provider environment pass-through on top of the scrubbed base. Only
 * non-secret configuration belongs here; credentials are never forwarded from
 * the host environment (055: `glm`/`kimi` reach the gateway with a scoped runner
 * token injected through `envOverrides`, never an upstream API key).
 */
const providerEnvironment: Record<ProviderDriverId, string[]> = {
  'claude-code': ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  codex: ['CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY'],
  bb: ['BB_DATA_DIR'],
  claudexor: ['CLAUDEXOR_CONFIG_DIR'],
  glm: ['CLAUDE_CONFIG_DIR'],
  kimi: ['CLAUDE_CONFIG_DIR'],
};

/** Upstream credentials that `envOverrides` must never carry into a child process. */
const FORBIDDEN_OVERRIDES: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GLM_API_KEY',
  'KIMI_API_KEY',
  'ZAI_API_KEY',
  'MOONSHOT_API_KEY',
]);

function childEnv(provider: ProviderDriverId): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: searchPath().join(delimiter), GIT_TERMINAL_PROMPT: '0' };
  for (const key of [...environmentKeys, ...providerEnvironment[provider]]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
}

export function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

export function sessionId(value: unknown): string | null {
  return typeof value === 'string' && shortId.test(value) ? value : null;
}

export function workerResumeId(turn: ProviderTurnRequest): string | null {
  if (turn.role !== 'worker' || turn.resumeSessionId === undefined) return null;
  const resume = sessionId(turn.resumeSessionId);
  if (!resume) throw new Error('Invalid provider session ID');
  return resume;
}

export function isReview(turn: ProviderTurnRequest): boolean {
  return turn.role === 'reviewer' || turn.role === 'qa';
}

export function isCoordination(turn: ProviderTurnRequest): boolean {
  return turn.role === 'planner' && turn.mode === 'coordination';
}

export async function checkedCwd(cwd: string): Promise<string> {
  if (!isAbsolute(cwd)) throw new Error('Provider worktree path must be absolute');
  if (!(await lstat(cwd)).isDirectory()) throw new Error('Provider worktree must be a directory');
  return realpath(cwd);
}

interface ProcessOptions {
  cwd: string;
  input?: string;
  signal?: AbortSignal;
  killGraceMs?: number;
  onLine?: (line: string) => void;
  recordProcess?: ProviderTurnRequest['recordProcess'];
  /**
   * Extra environment for this child, applied after the scrubbed base. Never a
   * host credential: upstream API keys are rejected outright.
   */
  envOverrides?: Record<string, string>;
}

interface ProcessResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export function runProviderProcess(
  provider: ProviderDriverId,
  executable: string,
  args: string[],
  options: ProcessOptions,
): Promise<ProcessResult> {
  const { cwd, input, signal, killGraceMs = 2000, onLine, recordProcess, envOverrides } = options;
  signal?.throwIfAborted();
  for (const key of Object.keys(envOverrides ?? {}))
    if (FORBIDDEN_OVERRIDES.has(key.toUpperCase()))
      throw new Error(`${provider} child environment must not carry an upstream credential`);
  return new Promise((resolve, reject) => {
    recordProcess?.('starting');
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(executable, args, {
        cwd,
        env: { ...childEnv(provider), ...envOverrides },
        shell: false,
        detached: !windows,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      recordProcess?.(undefined);
      throw error;
    }
    let stdout = '';
    let stderr = '';
    let failure: unknown;
    let killTimer: NodeJS.Timeout | undefined;
    let stopping = false;

    function kill(target: NodeJS.Signals) {
      if (child.pid === undefined) return;
      try {
        if (windows) child.kill(target);
        else process.kill(-child.pid, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failure ??= error;
      }
    }

    function stop(error: unknown) {
      failure ??= error;
      if (stopping) return;
      stopping = true;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), killGraceMs);
      killTimer.unref();
    }

    const onAbort = () => stop(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (error) => stop(error));
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') stop(error);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_LIMIT);
    });
    function consume(line: string) {
      if (line.length > MAX_FRAME) throw new Error(`${provider} output exceeded the frame limit`);
      onLine?.(line);
    }
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stopping) return;
      try {
        stdout += chunk;
        if (onLine) {
          let start = 0;
          for (let end = stdout.indexOf('\n'); end !== -1; end = stdout.indexOf('\n', start)) {
            consume(stdout.slice(start, end));
            start = end + 1;
            if (stopping) break;
          }
          stdout = stdout.slice(start);
        }
        if (stdout.length > MAX_FRAME)
          throw new Error(`${provider} output exceeded the frame limit`);
      } catch (error) {
        stop(error);
      }
    });
    child.once('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(killTimer);
      if (stopping) {
        // Reap children that closed their pipes but ignored group SIGTERM.
        if (!windows) kill('SIGKILL');
        reject(failure);
        return;
      }
      try {
        if (onLine && stdout.trim()) consume(stdout);
        resolve({ stdout: onLine ? '' : stdout, stderr, code });
      } catch (error) {
        reject(error);
      }
    });
    try {
      recordProcess?.(child.pid);
      child.stdin.end(input);
    } catch (error) {
      stop(error);
    }
  });
}

export type Progress = readonly [phase: SlotProgressPhase, summary: string];
export function toolProgress(name: string, command?: unknown): Progress | undefined {
  const action = typeof command === 'string' ? command : '';
  if (/\bgit\s+push\b/i.test(action)) return ['pushing', 'Pushing changes'];
  if (/\b(?:test|vitest|pytest|jest|check|typecheck|lint|build|cargo check)\b/i.test(action))
    return ['testing', 'Running checks'];
  if (/\bgit\s+(?:diff|show|log)\b/i.test(action)) return ['reviewing', 'Inspecting changes'];
  if (/edit|write|file_change|apply_patch|notebook/i.test(name))
    return ['editing', 'Editing files'];
  if (/read|glob|grep|search|list|command_execution|bash/i.test(name))
    return ['reading', 'Reading files'];
}

export function readTokenUsage(value: unknown, cost?: unknown): TokenUsageSample | undefined {
  const usage = record(value);
  if (!usage && cost === undefined) return;
  return {
    inputTokens: usage?.input_tokens ?? usage?.inputTokens,
    cachedInputTokens: usage?.cached_input_tokens ?? usage?.cachedInputTokens,
    outputTokens: usage?.output_tokens ?? usage?.outputTokens,
    totalTokens: usage?.total_tokens ?? usage?.totalTokens,
    estimatedCostUsd: cost ?? usage?.total_cost_usd ?? usage?.estimatedCostUsd,
  };
}

export function trackProgress(
  turn: ProviderTurnRequest,
  provider: ProviderDriverId,
  interval = 15_000,
) {
  const initial: Progress = isReview(turn)
    ? ['reviewing', 'Starting review']
    : ['reading', 'Starting turn'];
  let [phase, summary] = initial;
  let lastProgress = Date.now();
  const steps = new StepRingBuffer();
  const messageUsage = new Map<string, TurnTokenUsage>();
  let tokenUsage: TurnTokenUsage | undefined;

  function updateUsage({ sample, mode, messageId }: UsageUpdate) {
    if (messageId) {
      // Claude can repeat a message's running usage alongside separate content blocks.
      const previous = messageUsage.get(messageId);
      const current = accumulateTokenUsage(previous, provider, sample, 'cumulative');
      if (!current) return;
      messageUsage.set(messageId, current);
      sample = {
        inputTokens: current.inputTokens - (previous?.inputTokens ?? 0),
        cachedInputTokens: current.cachedInputTokens - (previous?.cachedInputTokens ?? 0),
        outputTokens: current.outputTokens - (previous?.outputTokens ?? 0),
        totalTokens: current.totalTokens - (previous?.totalTokens ?? 0),
      };
    }
    tokenUsage = accumulateTokenUsage(tokenUsage, provider, sample, mode);
  }

  const send = () => {
    if (!turn.onPulse) return;
    const silentSeconds = Math.max(0, Math.floor((Date.now() - lastProgress) / 1000));
    const isSilent = silentSeconds >= 300;
    const snapshot = steps.snapshot();
    turn.onPulse({
      phase,
      summary,
      lastProgressAt: new Date(lastProgress).toISOString(),
      silentSeconds,
      isSilent,
      waitReason: isSilent ? 'silent_member' : 'none',
      ...(snapshot.stepCount ? snapshot : {}),
      ...(tokenUsage ? { tokenUsage: { ...tokenUsage } } : {}),
    });
  };
  send();
  let callbackError: unknown;
  const timer =
    turn.onPulse &&
    setInterval(() => {
      try {
        send();
      } catch (error) {
        callbackError ??= error;
      }
    }, interval);
  timer?.unref();
  return {
    report(event: StreamEvent) {
      if (callbackError !== undefined) throw callbackError;
      const now = Date.now();
      let next = event.progress === true ? undefined : event.progress;
      let changed = Boolean(event.progress);
      for (const step of event.steps ?? []) {
        const at = step.at ?? now;
        if (step.action === 'complete' && steps.complete(at, step.id)) {
          changed = true;
          continue;
        }
        if (!step.input) continue;
        const classified = steps.start(step.input, at, step.id);
        if (step.action === 'complete') steps.complete(at, step.id);
        const { toolName, command } = step.input;
        if (typeof toolName === 'string') next ??= toolProgress(toolName, command);
        if (classified.phase) next ??= [classified.phase, classified.label];
        changed = true;
      }
      if (event.usage) {
        const previous = tokenUsage;
        updateUsage(event.usage);
        changed ||= tokenUsage !== previous;
      }
      if (event.terminal) {
        const { activeSubagents, recentSteps } = steps.snapshot();
        changed ||= activeSubagents > 0 || recentSteps.some((step) => step.durationMs === null);
        steps.finish(now);
      }
      if (!changed) return;
      if (next) [phase, summary] = next;
      lastProgress = now;
      send();
    },
    get tokenUsage() {
      return tokenUsage;
    },
    close() {
      if (timer) clearInterval(timer);
    },
  };
}

// A successful provider exit with a malformed result is distinct from a launch,
// quota, cancellation or transport failure. Never include the raw response.
export class InvalidProviderOutcome extends Error {}

function extractTrailingJsonObject(text: string): Record<string, unknown> | undefined {
  const end = text.lastIndexOf('}');
  if (end <= 0) return undefined;
  let start = text.indexOf('{');
  while (start !== -1 && start < end) {
    const candidate = record(parseJson(text.slice(start, end + 1)));
    if (candidate) return candidate;
    start = text.indexOf('{', start + 1);
  }
  return undefined;
}

export function parseOutcomeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  const fenced = /^```(?:json)?[^\r\n]*\r?\n([\s\S]+?)\r?\n```$/i.exec(text);
  let parsed = parseJson(fenced?.[1] ?? text);
  if (parsed === undefined) {
    const blocks = [...text.matchAll(/```(?:json)?[^\r\n]*\r?\n([\s\S]*?)\r?\n```/gi)];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const candidate = parseJson(blocks[i]![1]!.trim());
      if (candidate !== undefined) {
        parsed = candidate;
        break;
      }
    }
  }
  if (parsed === undefined) {
    // Claudexor `primaryOutput.text` wraps answers under a `# Answer` heading.
    const stripped = text.replace(/^(?:#{1,6}\s+[^\r\n]*\r?\n\s*)+/, '').trim();
    if (stripped !== text) {
      const innerFenced = /^```(?:json)?[^\r\n]*\r?\n([\s\S]+?)\r?\n```$/i.exec(stripped);
      parsed = parseJson(innerFenced?.[1] ?? stripped);
    }
    if (parsed === undefined) parsed = extractTrailingJsonObject(stripped);
  }
  return parsed;
}

export function validatedOutcome(
  provider: ProviderDriverId,
  role: ProviderTurnRequest['role'],
  value: unknown,
  allowNoAction = false,
  mode?: ProviderTurnRequest['mode'],
  coordinationKind?: ProviderTurnRequest['coordinationKind'],
) {
  value = parseOutcomeJson(value);
  const outcome = record(value);
  if (mode === 'coordination') {
    if (
      role !== 'planner' ||
      !outcome ||
      !conforms(plannerCoordinationResponseSchema(coordinationKind), outcome)
    )
      throw new InvalidProviderOutcome(`${provider} did not return a structured ${role} outcome`);
    return outcome;
  }
  const valid =
    outcome &&
    (role === 'planner'
      ? (Array.isArray(outcome.tasks) && outcome.tasks.length > 0) ||
        (allowNoAction === true &&
          ((Object.keys(outcome).length === 1 && outcome.action === 'no_action') ||
            (Object.keys(outcome).length === 3 &&
              outcome.action === 'request_change' &&
              outcome.classification === 'in_scope_prerequisite' &&
              typeof outcome.reason === 'string' &&
              outcome.reason.trim().length > 0 &&
              outcome.reason.length <= 2048)))
      : role === 'worker'
        ? outcome.outcome === 'completed' || outcome.outcome === 'failed'
        : // A QA turn reports a verdict on the integrated run (shared-runner's
          // turnkey QA contract), never a review decision.
          role === 'qa'
          ? (outcome.verdict === 'QA_PASS' || outcome.verdict === 'QA_FAIL') &&
            Array.isArray(outcome.criteriaChecks) &&
            Array.isArray(outcome.commandEvidence) &&
            (outcome.findings === undefined || Array.isArray(outcome.findings))
          : outcome.decision === 'SHIP' ||
            outcome.decision === 'NEEDS_WORK' ||
            outcome.decision === 'MAJOR_RETHINK');
  if (!valid)
    throw new InvalidProviderOutcome(`${provider} did not return a structured ${role} outcome`);
  return outcome;
}

export type NativeStepUpdate = { id?: string; at?: number } & (
  { action: 'start'; input: NativeStepInput } | { action: 'complete'; input?: NativeStepInput }
);

interface UsageUpdate {
  sample: TokenUsageSample;
  mode?: 'delta' | 'cumulative';
  messageId?: string;
}

export interface StreamEvent {
  progress?: Progress | true;
  steps?: NativeStepUpdate[];
  usage?: UsageUpdate;
  sessionId?: unknown;
  output?: unknown;
  terminal?: 'success' | 'failure';
  diagnostic?: unknown;
}

export interface StreamProtocol {
  id: ProviderDriverId;
  command: string;
  args: (
    turn: ProviderTurnRequest,
    resume: string | null,
    cwd: string,
  ) => string[] | Promise<{ args: string[]; cleanup: () => Promise<void> }>;
  read: () => (event: Record<string, unknown>) => StreamEvent | undefined;
  prompt?: (turn: ProviderTurnRequest) => string;
  validateOutcome?: (turn: ProviderTurnRequest, value: unknown) => Record<string, unknown>;
  /**
   * Per-turn environment layered over the scrubbed base (e.g. gateway base URL and
   * a scoped runner token). May be async to read a rotating token.
   */
  env?: (
    turn: ProviderTurnRequest,
    resume: string | null,
    cwd: string,
  ) => Promise<Record<string, string>> | Record<string, string>;
}

export class StreamingDriver implements ProviderDriver {
  readonly id: ProviderDriverId;

  constructor(
    private readonly protocol: StreamProtocol,
    private readonly options: ProviderDriverOptions,
  ) {
    this.id = protocol.id;
  }

  detect() {
    return findExecutable(this.protocol.command, this.options.executable);
  }

  classifyQuotaError(diagnostic: unknown, now?: Date | number) {
    return classifyProviderQuota(
      this.id,
      diagnostic,
      now,
      this.options.quotaCooldownMinutes,
      this.options.quotaSoftCeilingPercent,
    );
  }

  async executeTurn(turn: ProviderTurnRequest): Promise<ProviderTurnResult> {
    turn.signal?.throwIfAborted();
    const resume = workerResumeId(turn);
    const [binary, cwd] = await Promise.all([this.detect(), checkedCwd(turn.cwd)]);
    if (!binary) throw new Error(`${this.id} executable unavailable`);
    const progress = trackProgress(turn, this.id, this.options.pulseIntervalMs);
    const read = this.protocol.read();
    let outcome: unknown;
    let terminal: StreamEvent['terminal'];
    let session = resume;
    const diagnostics: unknown[] = [];
    let reportedSoft: QuotaWindowState | null = null;
    let cleanup: (() => Promise<void>) | undefined;
    try {
      const envOverrides = await this.protocol.env?.(turn, resume, cwd);
      const prepared = await this.protocol.args(turn, resume, cwd);
      if (!Array.isArray(prepared)) cleanup = prepared.cleanup;
      const exit = await runProviderProcess(
        this.id,
        binary,
        Array.isArray(prepared) ? prepared : prepared.args,
        {
          cwd,
          input: this.protocol.prompt ? this.protocol.prompt(turn) : turn.prompt,
          signal: turn.signal,
          killGraceMs: this.options.killGraceMs,
          recordProcess: turn.recordProcess,
          ...(envOverrides ? { envOverrides } : {}),
          onLine: (line) => {
            const raw = record(parseJson(line));
            const event = raw && read(raw);
            if (!event) return;
            if (event.progress || event.steps?.length || event.usage || event.terminal)
              progress.report(event);
            session = sessionId(event.sessionId) ?? session;
            if (event.output !== undefined) outcome = event.output;
            terminal = event.terminal ?? terminal;
            if (event.diagnostic !== undefined) {
              if (diagnostics.length === 32) diagnostics.shift();
              diagnostics.push(event.diagnostic);
              const quota = this.classifyQuotaError(event.diagnostic);
              if (quota?.state === 'soft_throttle' && quota.resetsAt !== reportedSoft?.resetsAt) {
                reportedSoft = quota;
                turn.onQuota?.(quota);
              }
            }
          },
        },
      );
      turn.signal?.throwIfAborted();
      if (exit.code === 0 && terminal === 'success') {
        return {
          kind: 'completed',
          sessionId: session,
          outcome: this.protocol.validateOutcome
            ? this.protocol.validateOutcome(turn, outcome)
            : validatedOutcome(
                this.id,
                turn.role,
                outcome,
                turn.allowNoAction,
                turn.mode,
                turn.coordinationKind,
              ),
          ...(progress.tokenUsage ? { tokenUsage: progress.tokenUsage } : {}),
        };
      }
      const quota = this.classifyQuotaError([...diagnostics, exit.stderr]);
      if (quota?.state === 'paused_limit') {
        progress.report({ terminal: 'failure' });
        return {
          kind: 'quota',
          quota,
          sessionId: session,
          ...(progress.tokenUsage ? { tokenUsage: progress.tokenUsage } : {}),
        };
      }
      throw new Error(`${this.id} turn failed (exit ${exit.code ?? 'signal'})`);
    } finally {
      progress.close();
      await cleanup?.();
    }
  }
}
