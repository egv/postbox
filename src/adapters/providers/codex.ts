import { isReview, record, StreamingDriver, toolProgress } from './runtime';
import type { StreamEvent } from './runtime';
import type { ProviderDriverOptions } from './types';

function readCodexEvent(event: Record<string, unknown>): StreamEvent | undefined {
  switch (event.type) {
    case 'thread.started':
      return { sessionId: event.thread_id };
    case 'turn.completed':
      return { terminal: 'success' };
    case 'turn.failed':
      return { terminal: 'failure', diagnostic: event };
    case 'error':
    case 'rate_limits':
      return { diagnostic: event };
    case 'item.started':
    case 'item.updated':
    case 'item.completed': {
      const item = record(event.item);
      if (!item || typeof item.type !== 'string') return;
      if (item.type === 'agent_message')
        return {
          progress: true,
          output: event.type === 'item.completed' ? item.text : undefined,
        };
      return { progress: toolProgress(item.type, item.command) ?? true };
    }
  }
}

export class CodexDriver extends StreamingDriver {
  constructor(options: ProviderDriverOptions = {}) {
    super(
      {
        id: 'codex',
        command: 'codex',
        args: (turn, resume, cwd) =>
          resume
            ? [
                'exec',
                '--cd',
                cwd,
                '--sandbox',
                'workspace-write',
                'resume',
                '--json',
                '--',
                resume,
                '-',
              ]
            : [
                'exec',
                '--json',
                '--sandbox',
                isReview(turn) ? 'read-only' : 'workspace-write',
                ...(turn.role === 'worker' ? [] : ['--ephemeral']),
                '-',
              ],
        read: readCodexEvent,
      },
      options,
    );
  }
}
