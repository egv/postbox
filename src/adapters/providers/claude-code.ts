import { isReview, record, StreamingDriver, toolProgress } from './runtime';
import type { StreamEvent } from './runtime';
import type { ProviderDriverOptions } from './types';

function readClaudeEvent(event: Record<string, unknown>): StreamEvent | undefined {
  if (event.type === 'result') {
    const failed =
      event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success');
    return {
      sessionId: event.session_id,
      terminal: failed ? 'failure' : 'success',
      output: event.structured_output ?? event.result,
      diagnostic: failed ? { ...event, message: event.result } : undefined,
    };
  }
  if (event.type === 'system' && event.subtype === 'init') return { sessionId: event.session_id };
  if (event.type === 'rate_limit_event' || event.type === 'error' || event.subtype === 'api_retry')
    return { diagnostic: event, sessionId: event.session_id };
  if (event.type === 'stream_event') return { progress: true };
  if (event.type !== 'assistant') return;
  const content = record(event.message)?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    const tool = record(block);
    if (tool?.type !== 'tool_use' || typeof tool.name !== 'string') continue;
    const progress = toolProgress(tool.name, record(tool.input)?.command);
    if (progress) return { progress };
  }
  return { progress: true };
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
        read: readClaudeEvent,
      },
      options,
    );
  }
}
