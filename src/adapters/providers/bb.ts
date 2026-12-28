import { setTimeout as delay } from 'node:timers/promises';
import type { ProviderDriverId } from '../../domain/wave1-types';
import { ClaudeCodeDriver } from './claude-code';
import { CodexDriver } from './codex';
import { ClaudexorDriver, type ClaudexorDriverOptions } from './claudexor';
import { GatewayClaudeDriver, type GatewayClaudeDriverOptions } from './gateway-claude';
import { classifyProviderQuota } from './quota';
import {
  checkedCwd,
  findExecutable,
  parseJson,
  readTokenUsage,
  record,
  runProviderProcess,
  sessionId,
  toolProgress,
  trackProgress,
  validatedOutcome,
  workerResumeId,
} from './runtime';
import type { NativeStepUpdate, StreamEvent } from './runtime';
import type {
  ProviderDriver,
  ProviderDriverOptions,
  ProviderTurnRequest,
  ProviderTurnResult,
} from './types';

interface BbDriverOptions extends ProviderDriverOptions {
  projectId?: string;
  machineId?: string;
  pollIntervalMs?: number;
}

interface BbSession {
  cwd: string;
  sequence: number;
}

const acpToolNames = new Map([
  ['read', 'Read'],
  ['edit', 'Edit'],
  ['delete', 'Edit'],
  ['move', 'Edit'],
  ['search', 'Search'],
  ['execute', 'Bash'],
  ['fetch', 'WebSearch'],
]);

function bbLogProgress(
  event: Record<string, unknown>,
  data: Record<string, unknown> | undefined,
): StreamEvent {
  const update = record(data?.update) ?? data;
  const type = update?.sessionUpdate ?? event.type;
  const toolName = update?.name ?? update?.toolName;
  const name = toolName ?? update?.title;
  const timestamp = event.timestamp ?? event.createdAt ?? event.ts;
  const timeMs = typeof timestamp === 'string' ? Date.parse(timestamp) : timestamp;
  const at = typeof timeMs === 'number' && Math.abs(timeMs) <= 8.64e15 ? timeMs : undefined;
  const typed = typeof type === 'string' ? type : '';
  const rawInput = update?.rawInput ?? update?.input;
  const command = update?.command ?? record(rawInput)?.command;
  let step: NativeStepUpdate | undefined;

  if (
    /^(?:subagent|agent)[._-](?:start(?:ed)?|spawn(?:ed)?|end(?:ed)?|complet(?:e|ed)|failed|stopped)$/.test(
      typed,
    )
  ) {
    const id =
      sessionId(update?.agentId ?? update?.agent_id ?? update?.subagentId ?? update?.id) ??
      undefined;
    const ends = /[._-](?:end(?:ed)?|complet(?:e|ed)|failed|stopped)$/.test(typed);
    step = {
      action: 'start',
      id,
      at,
      input: { kind: ends ? 'subagent_end' : 'subagent_start' },
    };
  } else if (
    /^tool(?:[._-]call)?(?:[._-](?:started|update|updated|completed|result))?$/.test(typed)
  ) {
    const id =
      sessionId(update?.toolCallId ?? update?.toolUseId ?? update?.tool_use_id ?? update?.id) ??
      undefined;
    const kind = typeof update?.kind === 'string' ? acpToolNames.get(update.kind) : undefined;
    const completes =
      /(?:completed|[._-]result)$/.test(typed) ||
      update?.status === 'completed' ||
      update?.status === 'failed' ||
      update?.status === 'cancelled';
    const input =
      typeof name === 'string' || kind
        ? { toolName: toolName ?? kind ?? name, command }
        : undefined;
    if (completes) step = { action: 'complete', id, at, input };
    else if (input) step = { action: 'start', id, at, input };
  }

  const sample = readTokenUsage(
    update?.usage ?? (/^(?:usage|usage_update|token_usage)$/.test(typed) ? update : undefined),
    update?.total_cost_usd,
  );
  return {
    progress:
      typeof name === 'string'
        ? (toolProgress(name, command) ?? true)
        : /assistant|tool|agent|turn/.test(typed) || undefined,
    steps: step && [step],
    usage: sample && { sample, mode: 'cumulative' },
  };
}

class BbCommandError extends Error {
  constructor(
    command: string,
    readonly diagnostic: unknown,
  ) {
    super(`bb thread ${command} failed`);
  }
}

async function invokeBbThread(
  executable: string,
  command: string,
  args: string[],
  options: Parameters<typeof runProviderProcess>[3],
) {
  const exit = await runProviderProcess(
    'bb',
    executable,
    ['thread', command, ...args, '--json'],
    options,
  );
  const value = parseJson(exit.stdout);
  if (exit.code !== 0 || record(value)?.ok === false)
    throw new BbCommandError(command, [value, exit.stderr]);
  if (value === undefined) throw new Error(`bb thread ${command} returned invalid JSON`);
  return value;
}

function bbThread(value: unknown, id: string, worktree: string) {
  const response = record(value);
  const thread = record(response?.thread);
  if (record(response?.environment)?.path !== worktree || thread?.id !== id)
    throw new Error('BB thread identity or worktree does not match');
  return thread;
}

const terminalStatuses = new Set([
  'idle',
  'completed',
  'stopped',
  'failed',
  'archived',
  'error',
  'interrupted',
  'cancelled',
]);

function hasTerminalStatus(thread: Record<string, unknown>) {
  const displayStatus = record(thread.runtime)?.displayStatus;
  return (
    typeof thread.status === 'string' &&
    terminalStatuses.has(thread.status) &&
    (displayStatus === undefined ||
      (typeof displayStatus === 'string' && terminalStatuses.has(displayStatus)))
  );
}

async function bbThreadIsSettled(
  thread: Record<string, unknown>,
  id: string,
  invoke: (command: string, args: string[]) => Promise<unknown>,
): Promise<boolean> {
  if (
    !hasTerminalStatus(thread) ||
    ![thread.queuedMessageCount, thread.activeBackgroundAgentCount].every(
      (count) => count === undefined || count === 0,
    )
  )
    return false;

  // An idle thread may still have background commands using its worktree.
  try {
    const value = await invoke('list', ['--thread', id, '--include-hidden', '--include-archived']);
    const row = Array.isArray(value)
      ? value.map(record).find((item) => item?.id === id)
      : undefined;
    if (
      !row ||
      (thread.environmentId !== undefined && row.environmentId !== thread.environmentId) ||
      !hasTerminalStatus(row) ||
      row.hasPendingInteraction === true ||
      (row.queuedWork !== undefined && row.queuedWork !== 'none')
    )
      return false;

    const activity = record(row.activity);
    return [
      activity?.activeBackgroundAgentCount,
      activity?.activeBackgroundCommandCount,
      activity?.activePlanModeCount,
      activity?.activeWorkflowCount,
    ].every((count) => count === 0);
  } catch {
    return false;
  }
}

export async function probeBbThreadSettlement(
  executable: string,
  id: string,
  worktree: string,
  cwd: string,
): Promise<boolean> {
  if (!sessionId(id)) return false;
  const invoke = (command: string, args: string[]) =>
    invokeBbThread(executable, command, args, { cwd, signal: AbortSignal.timeout(10_000) });
  try {
    const thread = bbThread(await invoke('show', [id]), id, worktree);
    return await bbThreadIsSettled(thread, id, invoke);
  } catch {
    return false;
  }
}

export class BbDriver implements ProviderDriver {
  readonly id = 'bb';
  private readonly sessions = new Map<string, BbSession>();

  constructor(private readonly options: BbDriverOptions = {}) {}

  detect() {
    return findExecutable('bb', this.options.executable);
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
    const [binary, cwd] = await Promise.all([this.detect(), checkedCwd(turn.cwd)]);
    if (!binary) throw new Error('bb executable unavailable');
    const project =
      this.options.projectId ?? process.env.POSTBOX_BB_PROJECT_ID ?? process.env.BB_PROJECT_ID;
    if (!sessionId(project)) throw new Error('BB project ID is required for isolated worktrees');
    const machine = this.options.machineId ?? process.env.POSTBOX_BB_MACHINE_ID;
    const requested = workerResumeId(turn);
    const cached = requested ? this.sessions.get(requested) : undefined;
    const resume = cached?.cwd === cwd ? requested : null;
    const progress = trackProgress(turn, this.id, this.options.pulseIntervalMs);
    let threadId = resume;
    let sequence = resume ? cached!.sequence : 0;
    let settled = false;
    let needsStop = false;
    let dispatchConfirmed = false;
    const diagnostics: unknown[] = [];

    const invoke = (command: string, args: string[], input?: string, settlement = false) => {
      const timeout = AbortSignal.timeout(10_000);
      const signal = !settlement && turn.signal ? AbortSignal.any([turn.signal, timeout]) : timeout;
      return invokeBbThread(binary, command, args, {
        cwd,
        input,
        signal,
        killGraceMs: this.options.killGraceMs,
      });
    };

    const show = async (id: string) => bbThread(await invoke('show', [id]), id, cwd);
    const markSettled = (id: string) => {
      turn.recordBbDispatch?.({ executable: binary, state: 'settled', threadId: id });
      settled = true;
    };

    try {
      if (resume) {
        this.sessions.delete(resume);
        const state = await show(resume);
        if (state.status !== 'idle' || !(await bbThreadIsSettled(state, resume, invoke)))
          throw new Error('bb rework session is not idle');
        // Until tell acknowledges this turn, idle could describe the preceding turn.
        turn.recordBbDispatch?.({ executable: binary, state: 'dispatching', threadId: resume });
        needsStop = true;
        // Allow the short dispatch RPC to settle so a cancellation can stop
        // the thread even when it arrives just as the turn is accepted.
        await invoke('tell', [resume, '--mode', 'auto', '--message-file', '-'], turn.prompt, true);
      } else {
        turn.recordBbDispatch?.({ executable: binary, state: 'dispatching' });
        const created = record(
          await invoke(
            'spawn',
            [
              '--project',
              project!,
              '--environment',
              cwd,
              ...(machine ? ['--machine', machine] : []),
              '--visibility',
              'hidden',
              '--permission-mode',
              'auto',
              '--prompt-file',
              '-',
            ],
            turn.prompt,
            true,
          ),
        );
        threadId = sessionId(created?.id);
        if (!threadId) throw new Error('bb thread spawn returned no thread ID');
        needsStop = true;
      }

      const id = threadId!;
      turn.recordBbDispatch?.({ executable: binary, state: 'spawned', threadId: id });
      dispatchConfirmed = true;
      let observedTurn = resume === null;
      for (;;) {
        turn.signal?.throwIfAborted();
        const state = await show(id);
        const events = await invoke('log', [id, '--after-seq', String(sequence), '--limit', '100']);
        if (!Array.isArray(events)) throw new Error('bb thread log returned invalid events');
        for (const value of events) {
          const event = record(value);
          const seq = event?.seq;
          if (!event || typeof seq !== 'number' || seq <= sequence) continue;
          sequence = seq;
          const data = record(event.data);
          progress.report(bbLogProgress(event, data));
          if (
            typeof event.type === 'string' &&
            /(?:error|failure|quota|rate.limit)/.test(event.type)
          ) {
            if (diagnostics.length === 32) diagnostics.shift();
            diagnostics.push(data);
            const quota = this.classifyQuotaError(data);
            if (quota?.state === 'soft_throttle') turn.onQuota?.(quota);
          }
          observedTurn = true;
        }
        if (events.length === 100) continue;

        if (
          state.status === 'idle' &&
          observedTurn &&
          (await bbThreadIsSettled(state, id, invoke))
        ) {
          markSettled(id);
          const result = record(await invoke('output', [id]));
          const outcome = validatedOutcome(
            this.id,
            turn.role,
            result?.output,
            turn.allowNoAction,
            turn.mode,
            turn.coordinationKind,
          );
          progress.report({ terminal: 'success' });
          if (turn.role === 'worker') {
            this.sessions.set(id, { cwd, sequence });
            if (this.sessions.size > 128) this.sessions.delete(this.sessions.keys().next().value!);
          }
          return {
            kind: 'completed',
            outcome,
            sessionId: id,
            ...(progress.tokenUsage ? { tokenUsage: progress.tokenUsage } : {}),
          };
        }
        if (
          typeof state.status === 'string' &&
          ['error', 'failed', 'interrupted', 'stopped', 'cancelled', 'archived'].includes(
            state.status,
          )
        ) {
          if (await bbThreadIsSettled(state, id, invoke)) markSettled(id);
          throw new BbCommandError('turn', [state.error, ...diagnostics]);
        }
        await delay(this.options.pollIntervalMs ?? 1000, undefined, { signal: turn.signal });
      }
    } catch (error) {
      turn.signal?.throwIfAborted();
      if (error instanceof BbCommandError) {
        const quota = this.classifyQuotaError([error.diagnostic, ...diagnostics]);
        if (quota?.state === 'paused_limit') {
          progress.report({ terminal: 'failure' });
          return {
            kind: 'quota',
            quota,
            sessionId: threadId,
            ...(progress.tokenUsage ? { tokenUsage: progress.tokenUsage } : {}),
          };
        }
      }
      throw error;
    } finally {
      progress.close();
      if (threadId && needsStop && !settled) {
        await invoke('stop', [threadId], undefined, true);
        if (
          dispatchConfirmed &&
          turn.recordBbDispatch &&
          (await probeBbThreadSettlement(binary, threadId, cwd, cwd))
        )
          markSettled(threadId);
      }
    }
  }
}

type ProviderOptions = {
  'claude-code'?: ProviderDriverOptions;
  codex?: ProviderDriverOptions;
  bb?: BbDriverOptions;
  claudexor?: ClaudexorDriverOptions;
  glm?: Omit<GatewayClaudeDriverOptions, 'provider'>;
  kimi?: Omit<GatewayClaudeDriverOptions, 'provider'>;
};

/**
 * Every driver Postbox can run. `claudexor`, `glm`, and `kimi` are unconfigured
 * unless given a daemon / gateway, so `detect()` reports null for them and they
 * never advertise a slot by default (055 FR-004/FR-006/FR-008).
 */
export function createProviderDrivers(
  options: ProviderOptions = {},
): Record<ProviderDriverId, ProviderDriver> {
  return {
    'claude-code': new ClaudeCodeDriver(options['claude-code']),
    codex: new CodexDriver(options.codex),
    bb: new BbDriver(options.bb),
    claudexor: new ClaudexorDriver(options.claudexor),
    glm: new GatewayClaudeDriver({ ...options.glm, provider: 'glm' }),
    kimi: new GatewayClaudeDriver({ ...options.kimi, provider: 'kimi' }),
  };
}

export async function detectInstalledProviders(
  options?: ProviderOptions,
): Promise<ProviderDriverId[]> {
  const detected = await Promise.all(
    Object.values(createProviderDrivers(options)).map(async (driver) =>
      (await driver.detect()) ? driver.id : null,
    ),
  );
  return detected.filter((id) => id !== null);
}
