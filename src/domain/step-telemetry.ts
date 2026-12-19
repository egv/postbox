import { createHash } from 'node:crypto';
import type {
  ProviderDriverId,
  SanitizedStepCategory,
  SanitizedStepEvent,
  SlotProgressPhase,
  TurnTokenUsage,
} from './wave1-types';

export const MAX_RECENT_STEPS = 12;

export interface NativeStepInput {
  kind?: 'tool' | 'turn' | 'subagent_start' | 'subagent_end';
  toolName?: unknown;
  command?: unknown;
}

export interface ClassifiedStep {
  category: SanitizedStepCategory;
  label: string;
  phase?: SlotProgressPhase;
  subagentDelta?: -1 | 1;
}

function classifyCommand(command: string): ClassifiedStep {
  const text = command.slice(0, 4096).trim();
  const shell = /^(?:[\w./-]+\/)?(?:bash|sh|zsh|dash)\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(text);
  // Match command segments while keeping separators inside quoted arguments together.
  const segments = (shell?.[2] ?? text).matchAll(
    /(?:[^'"\\\r\n|&;]|\\[^\r\n]|"(?:[^"\\]|\\[\s\S])*"|'[^']*')+/g,
  );
  for (const [segment] of segments) {
    const action = segment.trim().replace(/^(?:[a-z_][\w]*=(?:[^\s'"]|"[^"]*"|'[^']*')*\s+)+/i, '');
    const executable = action.replace(/^[\w./-]+\//, '').toLowerCase();
    if (/^git\s+push(?:\s|$)/.test(executable))
      return { category: 'git', label: 'Pushing changes', phase: 'pushing' };
    if (/^git\s+diff(?:\s|$)/.test(executable))
      return { category: 'git', label: 'Inspecting git diff', phase: 'reviewing' };
    if (/^git(?:\s|$)/.test(executable))
      return { category: 'git', label: 'Running git', phase: 'reviewing' };

    const script = executable.replace(
      /^(?:npx\s+(?:(?:--yes|-y)\s+)?|(?:npm|pnpm|yarn)\s+(?:exec\s+(?:--\s+)?|dlx\s+|run\s+)?|uv\s+run\s+)/,
      '',
    );
    for (const [pattern, label] of [
      [/^vitest(?:\s|$)/, 'Running vitest'],
      [/^pytest(?:\s|$)/, 'Running pytest'],
      [/^jest(?:\s|$)/, 'Running Jest'],
      [
        /^(?:test|check|typecheck|lint|build|(?:go|cargo)\s+(?:test|check|build))(?:\s|$)/,
        'Running checks',
      ],
    ] as const) {
      if (pattern.test(script)) return { category: 'testing', label, phase: 'testing' };
    }
    if (/^(?:rg|grep|find|fd)(?:\s|$)/.test(executable))
      return { category: 'searching', label: 'Searching files', phase: 'reading' };
    if (/^(?:cat|head|tail|ls)(?:\s|$)/.test(executable))
      return { category: 'reading', label: 'Reading files', phase: 'reading' };
  }
  return { category: 'reading', label: 'Running a command', phase: 'reading' };
}

/** Use only fixed labels, since any provider-controlled argument can carry sensitive data. */
export function classifySanitizedStep(input: NativeStepInput): ClassifiedStep {
  if (input.kind === 'subagent_end')
    return { category: 'subagent', label: 'Subagent finished', subagentDelta: -1 };
  const name = typeof input.toolName === 'string' ? input.toolName.toLowerCase() : '';
  if (input.kind === 'subagent_start' || /^(?:agent|task|spawn_agent)$/.test(name))
    return { category: 'subagent', label: 'Subagent active', subagentDelta: 1 };
  switch (name) {
    case 'bash':
    case 'shell':
    case 'command_execution':
      return classifyCommand(typeof input.command === 'string' ? input.command : '');
    case 'glob':
    case 'grep':
    case 'search':
      return { category: 'searching', label: 'Searching files', phase: 'reading' };
    case 'websearch':
    case 'web_search':
      return { category: 'searching', label: 'Searching the web', phase: 'reading' };
    case 'read':
    case 'list':
      return { category: 'reading', label: 'Reading files', phase: 'reading' };
    case 'edit':
    case 'multiedit':
    case 'write':
    case 'file_change':
    case 'apply_patch':
    case 'notebookedit':
      return { category: 'editing', label: 'Editing files', phase: 'editing' };
    case 'review':
      return { category: 'reviewing', label: 'Reviewing changes', phase: 'reviewing' };
    default:
      return { category: 'thinking', label: 'Working' };
  }
}

interface TrackedStep {
  key: string | undefined;
  startedAtMs: number;
  event: SanitizedStepEvent;
}

function stepKey(id: string | undefined): string | undefined {
  return id ? createHash('sha256').update(id).digest('hex') : undefined;
}

function endStep(step: TrackedStep, nowMs: number): void {
  step.event.durationMs ??= Math.max(0, Math.floor(nowMs - step.startedAtMs));
}

export class StepRingBuffer {
  private readonly recent: TrackedStep[] = [];
  private readonly keyedSubagents = new Set<string>();
  private readonly evictedActiveKeys = new Set<string>();
  private unkeyedSubagents = 0;
  private count = 0;

  start(input: NativeStepInput, nowMs: number, id?: string): ClassifiedStep {
    const step = classifySanitizedStep(input);
    const key = stepKey(id);
    if (step.subagentDelta === -1) {
      const active = this.recent.findLast(
        (candidate) =>
          candidate.key === key &&
          candidate.event.category === 'subagent' &&
          candidate.event.durationMs === null,
      );
      if (active) endStep(active, nowMs);
      if (key) this.keyedSubagents.delete(key);
      else this.unkeyedSubagents = Math.max(0, this.unkeyedSubagents - 1);
      return step;
    }
    if (
      key &&
      (this.keyedSubagents.has(key) ||
        this.evictedActiveKeys.has(key) ||
        this.recent.some((candidate) => candidate.key === key))
    )
      return step;

    const preceding = this.recent.findLast(
      (candidate) =>
        candidate.key === undefined &&
        candidate.event.category !== 'subagent' &&
        candidate.event.durationMs === null,
    );
    if (preceding) endStep(preceding, nowMs);

    if (step.subagentDelta === 1) {
      if (key) this.keyedSubagents.add(key);
      else this.unkeyedSubagents++;
    }
    this.recent.push({
      key,
      startedAtMs: nowMs,
      event: {
        index: ++this.count,
        category: step.category,
        label: step.label,
        startedAt: new Date(nowMs).toISOString(),
        durationMs: null,
      },
    });
    if (this.recent.length > MAX_RECENT_STEPS) {
      const evicted = this.recent.shift();
      if (
        evicted?.key &&
        evicted.event.durationMs === null &&
        evicted.event.category !== 'subagent'
      )
        this.evictedActiveKeys.add(evicted.key);
    }
    return step;
  }

  complete(nowMs: number, id?: string): boolean {
    const key = stepKey(id);
    const active = this.recent.findLast(
      (candidate) => candidate.key === key && candidate.event.durationMs === null,
    );
    if (active) endStep(active, nowMs);
    if (key) {
      const matchedKey = this.keyedSubagents.delete(key) || this.evictedActiveKeys.delete(key);
      return active !== undefined || matchedKey;
    }
    if (this.unkeyedSubagents > 0 && (!active || active.event.category === 'subagent')) {
      this.unkeyedSubagents--;
      return true;
    }
    return active !== undefined;
  }

  finish(nowMs: number): void {
    for (const step of this.recent) endStep(step, nowMs);
    this.keyedSubagents.clear();
    this.evictedActiveKeys.clear();
    this.unkeyedSubagents = 0;
  }

  snapshot() {
    return {
      recentSteps: this.recent.map(({ event }) => ({ ...event })),
      stepCount: this.count,
      activeSubagents: this.keyedSubagents.size + this.unkeyedSubagents,
    };
  }
}

export interface TokenUsageSample {
  /** Total input tokens, including cached input. */
  inputTokens?: unknown;
  cachedInputTokens?: unknown;
  outputTokens?: unknown;
  totalTokens?: unknown;
  estimatedCostUsd?: unknown;
}

// Reference estimates in USD per million tokens, independent of the selected model.
const costRates: Record<
  ProviderDriverId,
  readonly [input: number, cached: number, output: number]
> = {
  'claude-code': [3, 0.3, 15],
  codex: [1.25, 0.125, 10],
  bb: [1, 0.1, 5],
  // OAuth subscription harnesses (claude/codex/agy) pooled by Claudexor; Claude-class reference.
  claudexor: [3, 0.3, 15],
  // Same reference rates as the vault upstream presets (055 FR-002).
  glm: [0.6, 0.11, 2.2],
  kimi: [0.6, 0.15, 2.5],
};

function nonnegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function tokenCount(value: unknown): number | undefined {
  const count = nonnegative(value);
  return count === undefined ? undefined : Math.min(Math.floor(count), Number.MAX_SAFE_INTEGER);
}

function roundCost(value: number): number {
  const microdollars = value * 1_000_000;
  if (microdollars <= Number.MAX_SAFE_INTEGER) return Math.round(microdollars) / 1_000_000;
  return Math.min(value, Number.MAX_VALUE);
}

export function sumTokenUsage(
  usages: readonly (TurnTokenUsage | null | undefined)[],
): TurnTokenUsage | undefined {
  let total: TurnTokenUsage | undefined;
  for (const usage of usages) {
    if (!usage) continue;
    total ??= {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: null,
    };
    total.inputTokens = Math.min(total.inputTokens + usage.inputTokens, Number.MAX_SAFE_INTEGER);
    total.cachedInputTokens = Math.min(
      total.cachedInputTokens + usage.cachedInputTokens,
      Number.MAX_SAFE_INTEGER,
    );
    total.outputTokens = Math.min(total.outputTokens + usage.outputTokens, Number.MAX_SAFE_INTEGER);
    total.totalTokens = Math.min(total.totalTokens + usage.totalTokens, Number.MAX_SAFE_INTEGER);
    if (usage.estimatedCostUsd !== null)
      total.estimatedCostUsd = (total.estimatedCostUsd ?? 0) + usage.estimatedCostUsd;
  }
  if (total && total.estimatedCostUsd !== null)
    total.estimatedCostUsd = roundCost(total.estimatedCostUsd);
  return total;
}

function estimateCost(provider: ProviderDriverId, usage: TurnTokenUsage): number {
  const [input, cached, output] = costRates[provider];
  const uncached = usage.inputTokens - usage.cachedInputTokens;
  return roundCost(
    (uncached * input + usage.cachedInputTokens * cached + usage.outputTokens * output) / 1_000_000,
  );
}

/** Accumulate a usage delta or reconcile a cumulative provider snapshot.
 * A reported turn cost supersedes the earlier fallback estimate.
 */
export function accumulateTokenUsage(
  previous: TurnTokenUsage | null | undefined,
  provider: ProviderDriverId,
  sample: TokenUsageSample,
  mode: 'delta' | 'cumulative' = 'delta',
): TurnTokenUsage | undefined {
  const input = tokenCount(sample.inputTokens);
  const cached = tokenCount(sample.cachedInputTokens);
  const output = tokenCount(sample.outputTokens);
  const total = tokenCount(sample.totalTokens);
  const reportedCost = nonnegative(sample.estimatedCostUsd);
  if ([input, cached, output, total, reportedCost].every((value) => value === undefined))
    return previous ?? undefined;

  const usage: TurnTokenUsage = {
    inputTokens: Math.max(input ?? 0, cached ?? 0),
    cachedInputTokens: cached ?? 0,
    outputTokens: output ?? 0,
    totalTokens: total ?? 0,
    estimatedCostUsd: null,
  };
  if (mode === 'cumulative' && previous) {
    usage.inputTokens = Math.max(usage.inputTokens, previous.inputTokens);
    usage.cachedInputTokens = Math.max(usage.cachedInputTokens, previous.cachedInputTokens);
    usage.outputTokens = Math.max(usage.outputTokens, previous.outputTokens);
    usage.totalTokens = Math.max(usage.totalTokens, previous.totalTokens);
  }
  usage.totalTokens = Math.min(
    Math.max(usage.totalTokens, usage.inputTokens + usage.outputTokens),
    Number.MAX_SAFE_INTEGER,
  );

  const next = mode === 'delta' && previous ? (sumTokenUsage([previous, usage]) ?? usage) : usage;
  const previousCost = previous?.estimatedCostUsd ?? 0;
  if (reportedCost !== undefined) {
    next.estimatedCostUsd = roundCost(
      mode === 'delta' ? previousCost + reportedCost : reportedCost,
    );
  } else {
    const estimatedDelta =
      estimateCost(provider, next) - (previous ? estimateCost(provider, previous) : 0);
    next.estimatedCostUsd = roundCost(previousCost + Math.max(0, estimatedDelta));
  }
  return next;
}
