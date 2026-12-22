import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

// Constrain the wire shape only. The runner still checks the full proposal
// contract and DAG before submitting it. Keep this in the standalone bundle.
async function plannerArgs(args: string[], allowNoAction = false) {
  const text = { type: 'string' };
  const list = { type: 'array', items: text };
  const flag = { type: 'boolean' };
  const fields = {
    key: text,
    title: text,
    description: text,
    dependsOn: list,
    substantial: flag,
    integration: flag,
    role: { type: 'string', enum: ['worker', 'dev'] },
    capabilities: list,
    reviewCapabilities: list,
  };
  const task = {
    type: 'object',
    additionalProperties: false,
    properties: fields,
    required: Object.keys(fields),
  };
  const planSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['tasks'],
    properties: { tasks: { type: 'array', items: task, minItems: 1, maxItems: 100 } },
  };
  const schema = allowNoAction
    ? {
        anyOf: [
          planSchema,
          {
            type: 'object',
            additionalProperties: false,
            required: ['action'],
            properties: { action: { const: 'no_action' } },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['action', 'classification', 'reason'],
            properties: {
              action: { const: 'request_change' },
              classification: { const: 'in_scope_prerequisite' },
              reason: text,
            },
          },
        ],
      }
    : planSchema;
  const dir = await mkdtemp(join(tmpdir(), 'postbox-plan-'));
  const path = join(dir, 'schema.json');
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    await writeFile(path, JSON.stringify(schema), { flag: 'wx', mode: 0o600 });
    return { args: [...args, '--output-schema', path, '-'], cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export class CodexDriver extends StreamingDriver {
  constructor(options: ProviderDriverOptions = {}) {
    super(
      {
        id: 'codex',
        command: 'codex',
        args: (turn, resume, cwd) => {
          if (resume)
            return [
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
            ];
          const args = [
            'exec',
            '--json',
            '--sandbox',
            isReview(turn) ? 'read-only' : 'workspace-write',
          ];
          if (turn.role !== 'worker') args.push('--ephemeral');
          return turn.role === 'planner' ? plannerArgs(args, turn.allowNoAction) : [...args, '-'];
        },
        read: readCodexTurn,
      },
      options,
    );
  }
}
