import { isReview, readTokenUsage, record, sessionId, StreamingDriver } from './runtime';
import type { NativeStepUpdate, StreamEvent } from './runtime';
import type { ProviderDriverOptions } from './types';

function readClaudeUsage(value: unknown, cost?: unknown) {
  const sample = readTokenUsage(value, cost);
  if (!sample) return;
  const usage = record(value);
  const inputParts = [
    sample.inputTokens,
    usage?.cache_read_input_tokens,
    usage?.cache_creation_input_tokens,
  ].filter(
    (part): part is number => typeof part === 'number' && Number.isFinite(part) && part >= 0,
  );
  return {
    ...sample,
    inputTokens: inputParts.length ? inputParts.reduce((sum, part) => sum + part, 0) : undefined,
    cachedInputTokens: usage?.cache_read_input_tokens ?? sample.cachedInputTokens,
  };
}

function readClaudeTurn() {
  const backgroundTools = new Set<string>();
  const taskTools = new Map<string, string>();
  return (event: Record<string, unknown>): StreamEvent | undefined => {
    if (event.type === 'result') {
      const failed =
        event.is_error === true ||
        (typeof event.subtype === 'string' && event.subtype !== 'success');
      const sample = readClaudeUsage(event.usage, event.total_cost_usd);
      return {
        sessionId: event.session_id,
        terminal: failed ? 'failure' : 'success',
        output: event.structured_output ?? event.result,
        diagnostic: failed ? { ...event, message: event.result } : undefined,
        usage: sample && { sample, mode: 'cumulative' },
      };
    }
    if (event.type === 'system' && event.subtype === 'init') return { sessionId: event.session_id };
    if (
      event.type === 'rate_limit_event' ||
      event.type === 'error' ||
      event.subtype === 'api_retry'
    )
      return { diagnostic: event, sessionId: event.session_id };
    if (event.type === 'stream_event' || event.type === 'tool_progress') return { progress: true };
    if (event.type === 'system' && event.ambient !== true) {
      const task = sessionId(event.run_id ?? event.task_id);
      const tool = sessionId(event.tool_use_id);
      if (
        event.subtype === 'task_started' &&
        (event.task_type === 'local_agent' || event.task_type === 'remote_agent')
      ) {
        const id = tool ?? task ?? undefined;
        if (task && id) taskTools.set(task, id);
        if (tool && event.is_backgrounded === true) backgroundTools.add(tool);
        return { steps: [{ action: 'start', id, input: { kind: 'subagent_start' } }] };
      }
      if (event.subtype === 'task_notification') {
        const id = (task && taskTools.get(task)) || tool || task;
        if (task) taskTools.delete(task);
        if (id) {
          backgroundTools.delete(id);
          return { steps: [{ action: 'complete', id }] };
        }
      }
    }

    if (event.type !== 'assistant' && event.type !== 'user') return;
    const message = record(event.message);
    const steps: NativeStepUpdate[] = [];
    for (const value of Array.isArray(message?.content) ? message.content : []) {
      const block = record(value);
      if (
        event.type === 'assistant' &&
        block?.type === 'tool_use' &&
        typeof block.name === 'string'
      ) {
        const id = sessionId(block.id) ?? undefined;
        const input = record(block.input);
        if (id && /^(?:task|agent)$/i.test(block.name) && input?.run_in_background === true)
          backgroundTools.add(id);
        steps.push({
          action: 'start',
          id,
          input: { toolName: block.name, command: input?.command },
        });
      } else if (event.type === 'user' && block?.type === 'tool_result') {
        const id = sessionId(block.tool_use_id) ?? undefined;
        if (id && backgroundTools.has(id) && block.is_error !== true) continue;
        if (id) backgroundTools.delete(id);
        steps.push({ action: 'complete', id });
      }
    }
    if (event.type === 'user') return { steps };
    const sample = readClaudeUsage(message?.usage);
    return {
      progress: true,
      steps,
      usage: sample && { sample, messageId: sessionId(message?.id) ?? undefined },
    };
  };
}

export class ClaudeCodeDriver extends StreamingDriver {
  constructor(options: ProviderDriverOptions = {}) {
    super(
      {
        id: 'claude-code',
        command: 'claude',
        args: (turn, resume) => [
          '-p',
          '--output-format',
          'stream-json',
          '--verbose',
          '--include-partial-messages',
          '--setting-sources',
          'user',
          '--strict-mcp-config',
          '--permission-mode',
          isReview(turn) ? 'plan' : 'auto',
          '--permission-prompts',
          'none',
          ...(resume ? ['--resume', resume] : []),
          ...(turn.role === 'worker' ? [] : ['--no-session-persistence']),
        ],
        read: readClaudeTurn,
      },
      options,
    );
  }
}
