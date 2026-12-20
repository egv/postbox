import { isReview, readTokenUsage, record, sessionId, StreamingDriver } from './runtime';
import type { NativeStepUpdate, StreamEvent } from './runtime';
import type { ProviderDriverOptions } from './types';

const endedAgentStates = new Set(['interrupted', 'completed', 'errored', 'shutdown', 'not_found']);

function readCodexTurn() {
  // An item can finish after launching a child that is still running. Correlate
  // the child's state by its thread ID, independently of the tool call's ID.
  const activeAgents = new Map<string, string>();
  let agentSequence = 0;
  function collabSteps(item: Record<string, unknown>, completed: boolean): NativeStepUpdate[] {
    const states = record(item.agents_states) ?? {};
    const receivers = Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [];
    const steps: NativeStepUpdate[] = [];
    for (const rawId of new Set([...receivers, ...Object.keys(states)])) {
      const child = sessionId(rawId);
      if (!child) continue;
      const status = record(states[child])?.status;
      const existing = activeAgents.get(child);
      const ended = typeof status === 'string' && endedAgentStates.has(status);
      const closed = completed && item.tool === 'close_agent' && item.status !== 'failed';
      if (ended || closed) {
        if (existing) {
          steps.push({ action: 'complete', id: existing });
          activeAgents.delete(child);
        }
      } else if (
        !existing &&
        (status === 'running' ||
          status === 'pending_init' ||
          (completed && item.tool === 'spawn_agent' && item.status !== 'failed'))
      ) {
        const id = 'codex-agent:' + ++agentSequence;
        activeAgents.set(child, id);
        steps.push({ action: 'start', id, input: { kind: 'subagent_start' } });
      }
    }
    return steps;
  }

  return (event: Record<string, unknown>): StreamEvent | undefined => {
    switch (event.type) {
      case 'thread.started':
        return { sessionId: event.thread_id };
      case 'turn.completed':
      case 'turn.failed': {
        const sample = readTokenUsage(event.usage, event.total_cost_usd);
        return {
          terminal: event.type === 'turn.completed' ? 'success' : 'failure',
          diagnostic: event.type === 'turn.failed' ? event : undefined,
          usage: sample && { sample, mode: 'cumulative' },
        };
      }
      case 'error':
      case 'rate_limits':
        return { diagnostic: event };
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        const item = record(event.item);
        if (!item || typeof item.type !== 'string') return;
        const completed = event.type === 'item.completed';
        if (item.type === 'agent_message')
          return { progress: true, output: completed ? item.text : undefined };
        if (item.type === 'collab_tool_call')
          return { progress: true, steps: collabSteps(item, completed) };
        if (item.type === 'error' || item.type === 'todo_list') return { progress: true };

        const id = sessionId(item.id) ?? undefined;
        if (event.type === 'item.updated' && !id) return { progress: true };
        const input = {
          toolName: item.type === 'mcp_tool_call' ? item.tool : item.type,
          command: item.command ?? record(item.arguments)?.command,
        };
        return { progress: true, steps: [{ action: completed ? 'complete' : 'start', id, input }] };
      }
    }
  };
}

export class CodexDriver extends StreamingDriver {
  constructor(options: ProviderDriverOptions = {}) {
    super(
      {
        id: 'codex',
        command: 'codex',
        args: (turn, resume, cwd) => {
          return resume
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
              ];
        },
        read: readCodexTurn,
      },
      options,
    );
  }
}
