import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BbDriver } from '../src/adapters/providers/bb';
import { ClaudeCodeDriver } from '../src/adapters/providers/claude-code';
import { CodexDriver } from '../src/adapters/providers/codex';
import type { ProviderDriver } from '../src/adapters/providers/types';
import {
  MissionControlSnapshotSchema,
  RunBoardProjectionSchema,
  type MissionControlResponse,
} from '../src/contracts/mission-control';
import {
  accumulateTokenUsage,
  classifySanitizedStep,
  StepRingBuffer,
} from '../src/domain/step-telemetry';
import type { SlotProgressPulse, TurnTokenUsage } from '../src/domain/wave1-types';
import { makeHarness } from './helpers';

const command = [
  'OPENAI_API_KEY=sk-049-fixture curl --token cli-secret https://user:pass@example.com',
  'npx vitest run /home/private/fixture.test.ts | tee /tmp/private-log',
].join('\n');
const privateValues = [
  'OPENAI_API_KEY',
  'sk-049-fixture',
  '--token',
  'cli-secret',
  'https://user:pass@example.com',
  '/home/private',
  '/tmp/private-log',
];

function expectSanitized(value: unknown) {
  const serialized = JSON.stringify(value);
  for (const secret of privateValues) expect(serialized).not.toContain(secret);
}

const startedAt = '2026-01-02T03:04:05.000Z';
const startMs = Date.parse(startedAt);

describe('sanitized native steps and token accounting', () => {
  it.each([
    ['Bash', command, 'testing', 'Running vitest'],
    ['command_execution', 'git diff -- /home/private/worktree', 'git', 'Inspecting git diff'],
    ['shell', 'printf "%s" "npx vitest --token cli-secret"', 'reading', 'Running a command'],
    ['Edit', '/home/private/worktree', 'editing', 'Editing files'],
    ['Agent', 'https://user:pass@example.com', 'subagent', 'Subagent active'],
    ['--token cli-secret', command, 'thinking', 'Working'],
  ])('classifies %s with a fixed label', (toolName, input, category, label) => {
    const step = classifySanitizedStep({ toolName, command: input });
    expect(step).toMatchObject({ category, label });
    expectSanitized(step);
  });

  it('keeps the most recent twelve steps and tracks agents even after their steps roll off', () => {
    const buffer = new StepRingBuffer();
    buffer.start({ toolName: 'Agent' }, startMs, privateValues[2]);
    buffer.start({ toolName: 'Task' }, startMs + 1, 'second-agent');
    expect(buffer.snapshot().activeSubagents).toBe(2);

    for (let index = 0; index < 12; index++) {
      const now = startMs + index * 250;
      const id = 'command-' + index;
      buffer.start({ toolName: 'Bash', command }, now, id);
      buffer.start({ toolName: 'Bash', command }, now + 20, id);
      expect(buffer.complete(now + 125, id)).toBe(true);
    }
    const snapshot = buffer.snapshot();
    expect(snapshot).toMatchObject({ stepCount: 14, activeSubagents: 2 });
    expect(snapshot.recentSteps.map((step) => step.index)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
    ]);
    expect(snapshot.recentSteps[0]?.startedAt).toBe(startedAt);
    for (const step of snapshot.recentSteps)
      expect(step).toMatchObject({ category: 'testing', label: 'Running vitest', durationMs: 125 });
    expectSanitized(snapshot);

    expect(buffer.complete(startMs + 3000, privateValues[2])).toBe(true);
    expect(buffer.snapshot().activeSubagents).toBe(1);
    expect(buffer.complete(startMs + 3100, privateValues[2])).toBe(false);
    buffer.start({ toolName: 'Read' }, startMs + 3100);
    buffer.finish(startMs + 3375);
    expect(buffer.snapshot()).toMatchObject({ stepCount: 15, activeSubagents: 0 });
    expect(buffer.snapshot().recentSteps.at(-1)).toMatchObject({
      category: 'reading',
      durationMs: 275,
    });
  });

  it('normalizes counters, adds deltas, and reconciles cumulative samples with reported cost', () => {
    expect(
      accumulateTokenUsage(undefined, 'codex', {
        inputTokens: -1,
        outputTokens: Number.NaN,
        estimatedCostUsd: 'cli-secret',
      }),
    ).toBeUndefined();
    const initial = accumulateTokenUsage(undefined, 'codex', {
      inputTokens: 1000.9,
      cachedInputTokens: 500,
      outputTokens: 100,
    });
    expect(initial).toEqual({
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 100,
      totalTokens: 1100,
      estimatedCostUsd: 0.001688,
    });
    const delta = accumulateTokenUsage(initial, 'codex', { inputTokens: 100, outputTokens: 25 });
    expect(delta).toMatchObject({ inputTokens: 1100, outputTokens: 125, totalTokens: 1225 });
    expect(
      accumulateTokenUsage(
        delta,
        'codex',
        {
          inputTokens: 900,
          cachedInputTokens: 0,
          outputTokens: 140,
          estimatedCostUsd: 0.12345678,
        },
        'cumulative',
      ),
    ).toEqual({
      inputTokens: 1100,
      cachedInputTokens: 500,
      outputTokens: 140,
      totalTokens: 1240,
      estimatedCostUsd: 0.123457,
    });
  });
});

describe.skipIf(process.platform === 'win32')('provider stream replay', () => {
  let cwd: string | undefined;
  afterEach(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
    cwd = undefined;
  });

  async function replay(
    fixture: string,
    makeDriver: (executable: string) => ProviderDriver,
    expectedUsage: TurnTokenUsage,
  ) {
    cwd = await realpath(await mkdtemp(join(tmpdir(), 'postbox-049-replay-')));
    const executable = join(cwd, 'provider');
    await writeFile(executable, `#!${process.execPath}\n${fixture}\n`, { mode: 0o700 });
    const pulses: SlotProgressPulse[] = [];
    const result = await makeDriver(executable).executeTurn({
      cwd,
      role: 'worker',
      prompt: 'Replay fixture',
      signal: AbortSignal.timeout(20_000),
      onPulse: (pulse) => pulses.push(pulse),
    });
    expect(result).toMatchObject({
      kind: 'completed',
      outcome: { outcome: 'completed' },
      tokenUsage: expectedUsage,
    });
    expect(pulses.at(-1)?.tokenUsage).toEqual(expectedUsage);
    const usage = pulses.flatMap((pulse) => pulse.tokenUsage ?? []);
    const fields = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'totalTokens'] as const;
    for (const [index, sample] of usage.entries()) {
      for (const field of fields) {
        expect(Number.isInteger(sample[field])).toBe(true);
        expect(sample[field]).toBeGreaterThanOrEqual(usage[index - 1]?.[field] ?? 0);
      }
    }
    expectSanitized(pulses);
    return pulses;
  }

  const jsonLines = (events: unknown[]) =>
    `process.stdout.write(${JSON.stringify(events.map((event) => JSON.stringify(event)).join('\n') + '\n')});`;
  const workerOutcome = { outcome: 'completed' };

  it('replays Claude tool and background-agent lifecycle and reconciles duplicate message usage', async () => {
    const usage = {
      input_tokens: 1000,
      cache_read_input_tokens: 500,
      cache_creation_input_tokens: 250,
      output_tokens: 100,
    };
    const assistant = (id: string, content: unknown[]) => ({
      type: 'assistant',
      message: { id, usage, content },
    });
    const toolResult = (tool_use_id: string) => ({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id, content: privateValues.join(' ') }],
      },
    });
    const pulses = await replay(
      jsonLines([
        assistant('message-1', [
          { type: 'tool_use', id: 'shell', name: 'Bash', input: { command } },
        ]),
        assistant('message-1', [
          { type: 'tool_use', id: 'agent', name: 'Agent', input: { run_in_background: true } },
        ]),
        {
          type: 'system',
          subtype: 'task_started',
          task_type: 'local_agent',
          task_id: 'task-1',
          tool_use_id: 'agent',
          is_backgrounded: true,
        },
        toolResult('agent'),
        toolResult('shell'),
        { type: 'system', subtype: 'task_notification', task_id: 'task-1' },
        assistant('message-2', [
          {
            type: 'tool_use',
            id: 'edit',
            name: 'Edit',
            input: { file_path: '/home/private/fixture.test.ts' },
          },
        ]),
        {
          type: 'result',
          subtype: 'success',
          structured_output: workerOutcome,
          total_cost_usd: 0.12345678,
          usage: {
            input_tokens: 2000,
            cache_read_input_tokens: 1000,
            cache_creation_input_tokens: 500,
            output_tokens: 200,
          },
        },
      ]),
      (executable) => new ClaudeCodeDriver({ executable }),
      {
        inputTokens: 3500,
        cachedInputTokens: 1000,
        outputTokens: 200,
        totalTokens: 3700,
        estimatedCostUsd: 0.123457,
      },
    );
    expect(pulses).toContainEqual(
      expect.objectContaining({
        activeSubagents: 1,
        stepCount: 2,
        tokenUsage: {
          inputTokens: 1750,
          cachedInputTokens: 500,
          outputTokens: 100,
          totalTokens: 1850,
          estimatedCostUsd: 0.0054,
        },
      }),
    );
    expect(pulses).toContainEqual(
      expect.objectContaining({
        activeSubagents: 1,
        recentSteps: [
          expect.objectContaining({ label: 'Running vitest', durationMs: expect.any(Number) }),
          expect.objectContaining({ label: 'Subagent active', durationMs: null }),
        ],
      }),
    );
    expect(pulses.at(-1)).toMatchObject({
      activeSubagents: 0,
      stepCount: 3,
      recentSteps: [
        { category: 'testing', durationMs: expect.any(Number) },
        { category: 'subagent', durationMs: expect.any(Number) },
        { category: 'editing', durationMs: expect.any(Number) },
      ],
    });
  });

  it('deduplicates Codex updates and tracks a child after the spawning tool finishes', async () => {
    const item = (event: string, payload: Record<string, unknown>) => ({
      type: 'item.' + event,
      item: payload,
    });
    const shell = { type: 'command_execution', id: 'command', command };
    const collab = { type: 'collab_tool_call', receiver_thread_ids: ['child'] };
    const pulses = await replay(
      jsonLines([
        item('started', shell),
        item('updated', shell),
        item('completed', {
          ...collab,
          id: 'spawn',
          tool: 'spawn_agent',
          status: 'completed',
          agents_states: { child: { status: 'running' } },
        }),
        item('completed', shell),
        item('updated', {
          ...collab,
          id: 'wait',
          tool: 'wait',
          agents_states: { child: { status: 'completed' } },
        }),
        item('completed', {
          type: 'file_change',
          id: 'edit',
          changes: [{ path: '/home/private/worktree' }],
        }),
        item('completed', { type: 'agent_message', text: JSON.stringify(workerOutcome) }),
        {
          type: 'turn.completed',
          usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100 },
        },
      ]),
      (executable) => new CodexDriver({ executable }),
      {
        inputTokens: 1000,
        cachedInputTokens: 500,
        outputTokens: 100,
        totalTokens: 1100,
        estimatedCostUsd: 0.001688,
      },
    );
    expect(pulses).toContainEqual(
      expect.objectContaining({
        activeSubagents: 1,
        stepCount: 2,
        recentSteps: [
          expect.objectContaining({ label: 'Running vitest', durationMs: expect.any(Number) }),
          expect.objectContaining({ label: 'Subagent active', durationMs: null }),
        ],
      }),
    );
    expect(pulses.at(-1)).toMatchObject({
      activeSubagents: 0,
      stepCount: 3,
      recentSteps: [
        { category: 'testing', durationMs: expect.any(Number) },
        { category: 'subagent', durationMs: expect.any(Number) },
        { category: 'editing', durationMs: 0 },
      ],
    });
  });

  it('replays BB log timestamps and usage across native and ACP log events', async () => {
    const log = [
      { timestamp: startMs, type: 'tool_call', data: { id: 'shell', name: 'Bash', command } },
      { timestamp: startMs + 100, type: 'subagent.started', data: { agentId: 'child' } },
      {
        timestamp: startMs + 200,
        type: 'usage',
        data: { inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100 },
      },
      {
        timestamp: startMs + 250,
        type: 'tool',
        data: {
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'shell', status: 'completed' },
        },
      },
      { timestamp: startMs + 600, type: 'subagent.completed', data: { agentId: 'child' } },
      {
        timestamp: startMs + 700,
        type: 'usage_update',
        data: {
          input_tokens: 1000,
          cached_input_tokens: 500,
          output_tokens: 150,
          total_cost_usd: 0.00234567,
        },
      },
    ].map((event, index) => ({ ...event, seq: index + 1 }));
    const pulses = await replay(
      `
const thread = { id: 'thr_fixture', status: 'idle', environmentId: 'env_fixture' };
const activity = { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0,
  activePlanModeCount: 0, activeWorkflowCount: 0 };
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
switch (process.argv[3]) {
  case 'spawn': emit({ id: thread.id }); break;
  case 'show': emit({ thread, environment: { path: process.cwd() } }); break;
  case 'list': emit([{ ...thread, activity }]); break;
  case 'log': emit(${JSON.stringify(log)}); break;
  case 'output': emit({ output: ${JSON.stringify(workerOutcome)} }); break;
  default: process.exitCode = 1;
}
`,
      (executable) => new BbDriver({ executable, projectId: 'prj_fixture' }),
      {
        inputTokens: 1000,
        cachedInputTokens: 500,
        outputTokens: 150,
        totalTokens: 1150,
        estimatedCostUsd: 0.002346,
      },
    );
    expect(pulses).toContainEqual(
      expect.objectContaining({
        activeSubagents: 1,
        stepCount: 2,
        tokenUsage: {
          inputTokens: 1000,
          cachedInputTokens: 500,
          outputTokens: 100,
          totalTokens: 1100,
          estimatedCostUsd: 0.00105,
        },
      }),
    );
    expect(pulses.at(-1)).toMatchObject({
      activeSubagents: 0,
      stepCount: 2,
      recentSteps: [
        { category: 'testing', startedAt, durationMs: 250 },
        { category: 'subagent', durationMs: 500 },
      ],
    });
  });
});

class TextElement {
  readonly children: Array<TextElement | string> = [];
  readonly dataset: Record<string, string> = {};
  textContent = '';
  open = false;

  get childElementCount() {
    return this.children.length;
  }

  get text(): string {
    return [
      this.textContent,
      ...this.children.map((child) => (typeof child === 'string' ? child : child.text)),
    ].join(' ');
  }

  set innerHTML(_html: string) {
    throw new Error('Dashboard must render telemetry through textContent');
  }

  append(...children: Array<TextElement | string>) {
    this.children.push(...children);
  }
  replaceChildren(...children: Array<TextElement | string>) {
    this.children.splice(0, this.children.length, ...children);
  }
  addEventListener() {}
  setAttribute() {}
}

async function renderWebPage(html: string, runId: string, snapshot: MissionControlResponse) {
  const nodes = new Map<string, TextElement>();
  const getElementById = (id: string) => {
    const current = nodes.get(id) ?? new TextElement();
    nodes.set(id, current);
    return current;
  };
  await new Promise<void>((finished) => {
    runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1]!, {
      URLSearchParams,
      location: { pathname: '/mission-control', search: '?run=' + runId },
      document: { getElementById, createElement: () => new TextElement() },
      clearTimeout: () => undefined,
      setTimeout: () => finished(),
      fetch: async () => ({ ok: true, json: () => snapshot }),
    });
  });
  return { board: getElementById('board').text, pool: getElementById('pool').text };
}

it('projects, validates and safely renders telemetry in the task board and contributor pool', async () => {
  const h = await makeHarness();
  try {
    const { crew, store, missionControl, presence } = h.services;
    const operator = { tenantId: 'default', actorId: 'operator' };
    const run = await crew.start(operator, {
      brief: 'Implement live telemetry',
      workingContext: { repoPath: '/tmp/telemetry-project' },
    });
    const caller = (role: 'planner' | 'worker') => ({
      ...operator,
      actorId: store.listCrewMembers(run.id).find((member) => member.role === role)!.id,
    });
    await crew.submitPlan(caller('planner'), run.id, [{ id: 'task', description: 'Implement' }]);
    const worker = caller('worker');
    const task = crew.claimTask(worker, run.id)!;
    const legacy = missionControl.getBoard('default', run.id);
    expect(Value.Check(RunBoardProjectionSchema, legacy)).toBe(true);
    expect(legacy.tokenUsage).toBeUndefined();
    expect(legacy.tasks[0]?.assignee?.pulse?.recentSteps).toBeUndefined();

    const usage = {
      inputTokens: 1600,
      cachedInputTokens: 500,
      outputTokens: 200,
      totalTokens: 1800,
      estimatedCostUsd: 0.001234,
    };
    const previousUsage = {
      inputTokens: 2000,
      cachedInputTokens: 1000,
      outputTokens: 200,
      totalTokens: 2200,
      estimatedCostUsd: 0.002345,
    };
    const aggregate = {
      inputTokens: 3600,
      cachedInputTokens: 1500,
      outputTokens: 400,
      totalTokens: 4000,
      estimatedCostUsd: 0.003579,
    };
    const htmlCanary = '<img src=x onerror=alert(1)>';
    const pulse: SlotProgressPulse = {
      ...presence.getPulse('default', worker.actorId, h.clock.now().getTime()),
      phase: 'testing',
      recentSteps: [
        { index: 13, category: 'testing', label: 'Running vitest', startedAt, durationMs: 250 },
        { index: 14, category: 'subagent', label: htmlCanary, startedAt, durationMs: null },
      ],
      stepCount: 14,
      activeSubagents: 2,
      tokenUsage: usage,
    };
    vi.spyOn(presence, 'getPulse').mockReturnValue(pulse);
    const current = store.getCrewRun('default', run.id)!;
    store.updateCrewRun({ ...current, summary: { ...current.summary, tokenUsage: previousUsage } });

    const [apiNow, apiBoard, page, data, webBoard] = await Promise.all([
      h.app.inject('/v1/crew/now'),
      h.app.inject(`/v1/crew/runs/${run.id}/board`),
      h.app.inject(`/mission-control?run=${run.id}`),
      h.app.inject('/mission-control/data'),
      h.app.inject(`/mission-control/runs/${run.id}/board`),
    ]);
    for (const response of [apiNow, apiBoard, page, data, webBoard])
      expect(response.statusCode).toBe(200);
    const board = apiBoard.json();
    const snapshot = apiNow.json<MissionControlResponse>();
    expect(Value.Check(RunBoardProjectionSchema, board)).toBe(true);
    expect(Value.Check(MissionControlSnapshotSchema, snapshot)).toBe(true);
    expect(board).toMatchObject({
      tokenUsage: aggregate,
      tasks: [{ taskId: task.id, assignee: { pulse } }],
    });
    expect(snapshot.buckets.active).toMatchObject([{ tokenUsage: aggregate }]);
    expect(snapshot.contributorPool).toContainEqual(
      expect.objectContaining({
        nodeId: worker.actorId,
        activeAssignments: [expect.objectContaining({ taskId: task.id, pulse })],
      }),
    );

    const webSnapshot = data.json<MissionControlResponse>();
    for (const result of [webSnapshot.buckets.active[0], webBoard.json()]) {
      expect(result).toMatchObject({
        tokenUsage: aggregate,
        tasks: [
          {
            assignee: {
              pulse: {
                ...pulse,
                summary: 'Running tests',
                recentSteps: [
                  pulse.recentSteps![0],
                  { ...pulse.recentSteps![1], label: 'Subagent active' },
                ],
              },
            },
          },
        ],
      });
    }
    for (const response of [page, data, webBoard]) expect(response.body).not.toContain(htmlCanary);
    const publicText = await renderWebPage(page.body, run.id, webSnapshot);
    for (const view of [publicText.board, publicText.pool]) {
      for (const label of [
        'Live step timeline · 2 of 14 steps',
        'Running vitest',
        'Subagent active',
        '250 ms',
        'In progress',
        '2 subagents',
        '1.8K tokens',
        '≈$0.001234',
      ])
        expect(view).toContain(label);
    }
    expect(publicText.board).toContain('4K tokens');

    // Exercise DOM text handling independently of the server's public vocabulary.
    const unsafeText = await renderWebPage(page.body, run.id, snapshot);
    expect(unsafeText.board).toContain(htmlCanary);
    expect(unsafeText.pool).toContain(htmlCanary);

    const requirePlugin = createRequire(
      new URL('../bb-plugin-postbox/package.json', import.meta.url),
    );
    const { createElement } = requirePlugin(
      'react',
    ) as typeof import('../bb-plugin-postbox/node_modules/@types/react');
    const { renderToStaticMarkup } = requirePlugin(
      'react-dom/server',
    ) as typeof import('../bb-plugin-postbox/node_modules/@types/react-dom/server');
    // @ts-expect-error The plugin project configures JSX.
    const ui = await import('../bb-plugin-postbox/mission-control-board');
    const { PipelineBoard, NowPulseStrip } = ui;
    for (const html of [
      renderToStaticMarkup(createElement(PipelineBoard, { board })),
      renderToStaticMarkup(createElement(NowPulseStrip, { snapshot })),
    ]) {
      for (const label of [
        'Live step timeline · 2 of 14 steps',
        'Running vitest',
        '250 ms',
        '2 subagents',
        '1.8K tokens',
        '≈$0.001234',
      ])
        expect(html).toContain(label);
      expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
      expect(html).not.toContain(htmlCanary);
    }
    expect(renderToStaticMarkup(createElement(PipelineBoard, { board: legacy }))).not.toContain(
      'Live step timeline',
    );
  } finally {
    vi.restoreAllMocks();
    await h.app.close();
  }
});
