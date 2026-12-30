import { expect, it, vi } from 'vitest';
import type { CrewBoardResponse } from '../src/contracts/mission-control';

const stoppedAt = '2026-12-22T12:00:00.000Z';

function board(): CrewBoardResponse {
  const task: CrewBoardResponse['tasks'][number] = {
    taskId: 'run:ready',
    title: 'Unfinished work',
    description: 'Retained task brief',
    stage: 'queued',
    state: 'ready',
    waveIndex: 1,
    dependsOn: ['run:blocked'],
    role: 'worker',
    attempt: 0,
    maxAttempts: 3,
    ownerNeeded: true,
    attention: [{ kind: 'needsAuthor', reason: 'approval' }],
    waitReason: 'waiting_on_dependencies',
    assignee: {
      actorId: 'worker',
      githubLogin: null,
      provider: 'bb',
      memberState: 'active',
      pulse: {
        phase: 'editing',
        summary: 'Editing files',
        lastProgressAt: stoppedAt,
        silentSeconds: 240,
        isSilent: true,
        waitReason: 'none',
        recentSteps: [
          {
            index: 1,
            category: 'editing',
            label: 'Editing files',
            startedAt: stoppedAt,
            durationMs: null,
          },
        ],
      },
    },
    findingsSummary: { p1: 0, p2: 0, p3: 0 },
    decisionsCount: 1,
    reviewedSha: 'a'.repeat(40),
    integratedSha: 'b'.repeat(40),
    updatedAt: stoppedAt,
  };
  return {
    runId: 'run',
    sourceKind: 'local_crew',
    title: 'Terminal pipeline',
    brief: '',
    state: 'stopped',
    bucket: 'recent_completed',
    stage: 'queued',
    ownerNeeded: true,
    attention: [{ kind: 'needsAuthor', reason: 'approval' }],
    waitReason: 'waiting_on_operator_triage',
    currentWave: 1,
    totalWaves: 1,
    horizon: {
      calibrating: true,
      estimatedRemainingSeconds: 600,
      stageTelemetry: [{ stage: 'queued', sampleCount: 3, medianSeconds: 120, p90Seconds: 180 }],
    },
    counts: {
      totalTasks: 5,
      shippedTasks: 1,
      activeTasks: 1,
      blockedTasks: 1,
      needsAuthorTasks: 1,
      needsTriageTasks: 1,
    },
    github: null,
    tasks: [
      task,
      { ...task, taskId: 'run:blocked', title: 'Dependent work', state: 'blocked' },
      { ...task, taskId: 'run:failed', title: 'Failed work', state: 'failed' },
      {
        ...task,
        taskId: 'run:completed',
        title: 'Completed but unshipped work',
        state: 'completed',
        stage: 'in_review',
      },
      {
        ...task,
        taskId: 'run:delivered',
        title: 'Delivered work',
        state: 'completed',
        stage: 'delivered',
        dependsOn: [],
        ownerNeeded: false,
        attention: [],
        waitReason: 'none',
      },
    ],
    activeMembersCount: 0,
    historicalMembersCount: 1,
    charterSha256: null,
    createdAt: stoppedAt,
    updatedAt: stoppedAt,
  };
}

async function renderer() {
  // @ts-expect-error React types are supplied by the plugin's TypeScript project.
  const { createElement } = await import('../bb-plugin-postbox/node_modules/react');
  const { renderToStaticMarkup } =
    // @ts-expect-error React DOM types are supplied by the plugin's TypeScript project.
    await import('../bb-plugin-postbox/node_modules/react-dom/server');
  const path = '../bb-plugin-postbox/mission-control-board.tsx';
  const { PipelineBoard } = await import(path);
  return { createElement, renderToStaticMarkup, PipelineBoard };
}

it.each(['cancelled', 'stopped', 'legacy'] as const)(
  'renders %s work across native pipeline columns, cards and inspector without active controls',
  async (kind) => {
    const { createElement, renderToStaticMarkup, PipelineBoard } = await renderer();
    const run = board();
    if (kind !== 'legacy') {
      run.terminal = {
        kind,
        reason: kind === 'cancelled' ? 'cancelled' : 'maintenance',
        at: stoppedAt,
        timestampSource: kind === 'cancelled' ? 'cancellation_activity' : 'run_updated_at',
      };
    }
    const original = JSON.stringify(run);
    const renderTaskActions = vi.fn(() => createElement('button', null, 'Retry task'));
    const html = renderToStaticMarkup(
      createElement(PipelineBoard, { board: run, renderTaskActions, splitInspector: true }),
    );
    const label = kind === 'cancelled' ? 'Cancelled' : 'Stopped';
    expect(html).toContain(`aria-label="${label}"`);
    expect(html).toContain(`>${label}</span>`);
    expect(html).toContain(stoppedAt);
    expect(html).toContain(kind === 'legacy' ? 'Reason not recorded' : run.terminal!.reason);
    expect(html).toContain('Start a new run');
    expect(html).toContain('Delivered');
    expect(html).toContain('SHIP');
    expect(html).toContain('reviewed aaaaaaaa');
    expect(html).toContain('integrated bbbbbbbb');
    expect(html).toContain('1 decision');
    for (const misleading of [
      'Queued',
      'Waiting on',
      'Blocked by:',
      'Needs Author',
      'Needs Triage',
      'calibrating',
      'remaining',
      'Median',
      'Retry task',
      'In progress',
    ]) {
      expect(html).not.toContain(misleading);
    }
    expect(renderTaskActions).not.toHaveBeenCalled();
    expect(html).toContain('Duration not recorded');
    expect(JSON.stringify(run)).toBe(original);
  },
);

it('explains a stopped native pipeline without a plan', async () => {
  const { createElement, renderToStaticMarkup, PipelineBoard } = await renderer();
  const run = { ...board(), tasks: [], currentWave: 0, totalWaves: 0 };
  const html = renderToStaticMarkup(createElement(PipelineBoard, { board: run }));
  expect(html).toContain('Stopped before a task plan was created');
  expect(html).toContain('Start a new run');
  expect(html).not.toContain('No tasks in the pipeline yet');
  expect(html).not.toContain('Queued');
});

it('retains active native pipeline stages, waits, estimates and controls', async () => {
  const { createElement, renderToStaticMarkup, PipelineBoard } = await renderer();
  const run = { ...board(), state: 'executing' as const, bucket: 'active' as const };
  const renderTaskActions = vi.fn(() => createElement('button', null, 'Retry task'));
  const html = renderToStaticMarkup(
    createElement(PipelineBoard, { board: run, renderTaskActions }),
  );
  expect(html).toContain('Queued');
  expect(html).toContain('Waiting on');
  expect(html).toContain('Needs Author');
  expect(html).toContain('calibrating');
  expect(html).toContain('Median 2m');
  expect(html).toContain('Retry task');
  expect(renderTaskActions).toHaveBeenCalled();
  expect(html).not.toContain('Reason not recorded');
});
