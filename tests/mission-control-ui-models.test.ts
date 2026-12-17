import { expect, it } from 'vitest';
import * as crewList from '../bb-plugin-postbox/lib/crew-list';
import * as crewView from '../bb-plugin-postbox/lib/crew-view';
import type {
  ContributorPoolNodeView,
  MissionControlSnapshot,
  RunBoardProjection,
} from '../src/domain/wave1-types';

const now = '2026-11-27T12:00:00Z';
const older = '2026-11-25T12:00:00Z';
const exactDayAgo = '2026-11-26T12:00:00Z';

async function viewRenderer() {
  // @ts-expect-error React types are supplied by the plugin's TypeScript project.
  const { createElement } = await import('../bb-plugin-postbox/node_modules/react');
  const { renderToStaticMarkup } =
    // @ts-expect-error React DOM types are supplied by the plugin's TypeScript project.
    await import('../bb-plugin-postbox/node_modules/react-dom/server');
  return { createElement, renderToStaticMarkup };
}

it('keeps paused and newly finished runs visible while retaining a collapsed history count', () => {
  const runs = [
    { id: 'failed', state: 'failed', createdAt: now },
    { id: 'parked', state: 'paused', createdAt: older, summary: { reason: 'needs_human' } },
    {
      id: 'input',
      state: 'paused',
      createdAt: older,
      inputSupervision: { inputCounts: { waitingOwner: 1 } },
    },
    { id: 'decision', state: 'paused', createdAt: older, summary: { reason: 'needs_decision' } },
    { id: 'inactive', state: 'failed', createdAt: now, acknowledged: true },
    { id: 'hibernating', state: 'paused_limit', createdAt: now },
    { id: 'reviewing', state: 'reviewing', createdAt: now },
    { id: 'new-active-state', state: 'future_state', createdAt: now },
    { id: 'done', state: 'done', createdAt: older, updatedAt: now },
    { id: 'boundary', state: 'stopped', createdAt: exactDayAgo },
    { id: 'old', state: 'done', createdAt: older },
  ];
  const options = { nowMs: Date.parse(now) };
  const groups = crewList.groupRuns(runs, false, options);
  expect(groups.map(({ bucket, runs: items }) => [bucket, items.map((item) => item.id)])).toEqual([
    ['needs_attention', ['decision', 'failed', 'input', 'parked']],
    ['active', ['hibernating', 'new-active-state', 'reviewing']],
    ['recent_completed', ['done', 'boundary']],
  ]);
  expect(groups.historyCount).toBe(2);
  expect(
    crewList
      .groupRuns(runs, true, { ...options, recentHours: 1 })
      .at(-1)
      ?.runs.map((r) => r.id),
  ).toEqual(['inactive', 'boundary', 'old']);
  expect(crewList.runAttention(runs[2]!)).toEqual({
    ownerNeeded: false,
    attentionTier: 'needs_triage',
  });
  expect(crewList.runAttention({ state: 'done', createdAt: now, ownerNeeded: true })).toBeNull();
  expect(
    crewList.runAttention({
      state: 'paused',
      createdAt: now,
      summary: { ownerNeeded: false, reason: 'needs_human' },
    }),
  ).toEqual({ ownerNeeded: false, attentionTier: 'needs_triage' });
  expect(
    crewList.runAttention({
      state: 'planning',
      createdAt: now,
      inputSupervision: { phase: 'planning_blocked' },
    })?.ownerNeeded,
  ).toBe(false);
});

it('preserves explicit triage classification when legacy signals suggest an owner decision', () => {
  const legacy = {
    id: 'legacy',
    state: 'paused',
    createdAt: older,
    summary: { reason: 'needs_decision' },
  };
  const summaryTriage = {
    ...legacy,
    id: 'summary-triage',
    createdAt: now,
    summary: { ...legacy.summary, ownerNeeded: false },
  };
  const projectedTriage = {
    ...legacy,
    id: 'projected-triage',
    createdAt: now,
    ownerNeeded: false,
    summary: { ...legacy.summary, ownerNeeded: true },
    inputSupervision: { phase: 'planning_blocked', inputCounts: { waitingOwner: 1 } },
  };

  for (const run of [summaryTriage, projectedTriage]) {
    expect(crewList.runAttention(run)).toEqual({
      ownerNeeded: false,
      attentionTier: 'needs_triage',
    });
  }
  expect(crewList.runAttention(legacy)).toEqual({
    ownerNeeded: true,
    attentionTier: 'needs_owner',
  });
  expect(
    crewList
      .groupRuns([summaryTriage, projectedTriage, legacy], false)[0]
      ?.runs.map(({ id }) => id),
  ).toEqual(['legacy', 'projected-triage', 'summary-triage']);
});

const task: RunBoardProjection['tasks'][number] = {
  taskId: 'run:ui',
  title: 'Render board',
  description: 'Show the latest wave',
  stage: 'in_review',
  state: 'completed',
  waveIndex: 2,
  dependsOn: ['run:core'],
  role: 'worker',
  attempt: 2,
  maxAttempts: 4,
  ownerNeeded: false,
  waitReason: 'waiting_on_dependencies',
  assignee: {
    actorId: 'reviewer',
    githubLogin: 'lee',
    provider: 'codex',
    memberState: 'active',
    pulse: {
      phase: 'reviewing',
      summary: 'Checking test coverage',
      lastProgressAt: '2026-11-27T11:55:00Z',
      silentSeconds: 300,
      isSilent: true,
      waitReason: 'none',
    },
  },
  findingsSummary: { p1: 1, p2: 2, p3: 3 },
  decisionsCount: 2,
  reviewedSha: 'abcd1234',
  integratedSha: null,
  updatedAt: '2026-11-27T11:53:00Z',
};
const board: RunBoardProjection = {
  runId: 'run',
  sourceKind: 'local_crew',
  title: 'Mission Control',
  brief: 'Track progress',
  state: 'executing',
  bucket: 'active',
  stage: 'in_review',
  ownerNeeded: false,
  waitReason: 'none',
  currentWave: 2,
  totalWaves: 2,
  horizon: {
    calibrating: false,
    estimatedRemainingSeconds: 600,
    stageTelemetry: [{ stage: 'in_review', sampleCount: 3, medianSeconds: 180, p90Seconds: 300 }],
  },
  counts: {
    totalTasks: 2,
    shippedTasks: 0,
    activeTasks: 1,
    blockedTasks: 1,
    needsAuthorTasks: 0,
    needsTriageTasks: 0,
  },
  github: null,
  tasks: [
    {
      ...task,
      taskId: 'run:core',
      title: 'Core changes',
      stage: 'in_dev',
      state: 'claimed',
      waveIndex: 1,
      dependsOn: [],
      assignee: null,
      waitReason: 'none',
    },
    task,
  ],
  activeMembersCount: 1,
  historicalMembersCount: 2,
  charterSha256: null,
  createdAt: older,
  updatedAt: now,
};
const assignment = {
  runId: 'run',
  taskId: task.taskId,
  role: 'reviewer',
  pulse: task.assignee!.pulse!,
};
const node: ContributorPoolNodeView = {
  nodeId: 'host',
  userId: 'lee-user',
  githubLogin: 'lee',
  hostLabel: 'build-host',
  providers: ['codex'],
  roles: ['reviewer'],
  busySlots: 1,
  maxSlots: 2,
  ramAvailableMb: null,
  state: 'online',
  quotaStates: [],
  activeAssignments: [assignment],
  lastHeartbeatAt: now,
};
const snapshot: MissionControlSnapshot = {
  generatedAt: now,
  attentionCounts: { needsAuthor: 1, needsTriage: 2, silentSlots: 1, hibernatingSlots: 0 },
  buckets: { needsAttention: [], active: [board], recentCompleted: [], historyCount: 0 },
  contributorPool: [node],
};

it('shows who can act on overdue and supervisor holds without implying an author summons', async () => {
  const { createElement, renderToStaticMarkup } = await viewRenderer();
  const path = '../bb-plugin-postbox/mission-control-board.tsx';
  const { PipelineBoard } = await import(path);
  const held = {
    ...board,
    tasks: [
      {
        ...task,
        waitReason: 'input_overdue',
        attention: [{ kind: 'overdue', reason: 'technical' }],
      },
      {
        ...board.tasks[0],
        waitReason: 'waiting_on_supervisor',
        attention: [{ kind: 'needsSupervisor', reason: 'technical' }],
      },
    ],
  };
  const html = renderToStaticMarkup(
    createElement(PipelineBoard, { board: held, splitInspector: true }),
  );
  expect(html).toContain('Needs Supervisor');
  expect(html).toContain('Reminders exhausted');
  expect(html.match(/<strong>Overdue<\/strong>/g)).toHaveLength(2);
  expect(html).not.toContain('Needs Author');
});

it('renders dependency waves, exact blockers, findings and a timed or calibrating horizon', async () => {
  const { createElement, renderToStaticMarkup } = await viewRenderer();
  // The plugin compiles JSX with its own tsconfig.
  const path = '../bb-plugin-postbox/mission-control-board.tsx';
  const { PipelineBoard } = await import(path);
  const html = renderToStaticMarkup(createElement(PipelineBoard, { board }));
  for (const label of [
    'Clarifying',
    'Queued',
    'In Dev',
    'Code Review',
    'QA',
    'Delivered',
    'Wave 1 of 2',
    'Wave 2 of 2',
    'Waiting on Core changes (core)',
    'Attempt 3/4',
    'P1 1',
    'P2 2',
    'P3 3',
    '2 decisions',
    'Checking test coverage',
    'Median 3m',
    '10m remaining',
  ]) {
    expect(html).toContain(label);
  }
  const calibrating = {
    ...board,
    horizon: {
      calibrating: true,
      estimatedRemainingSeconds: null,
      stageTelemetry: [{ stage: 'in_review', sampleCount: 2, medianSeconds: 180, p90Seconds: 300 }],
    },
  };
  const cold = renderToStaticMarkup(createElement(PipelineBoard, { board: calibrating }));
  expect(cold).toContain('Wave 2 of 2 (calibrating)');
  expect(cold).not.toContain('10m remaining');
  const unsampled = { ...calibrating, horizon: { ...calibrating.horizon, stageTelemetry: [] } };
  expect(renderToStaticMarkup(createElement(PipelineBoard, { board: unsampled }))).toContain(
    'Wave 2 of 2 (calibrating)',
  );
});

it('shows active slots, attention totals, exact waiting badges and silence at 300s', async () => {
  const { createElement, renderToStaticMarkup } = await viewRenderer();
  const path = '../bb-plugin-postbox/mission-control-board.tsx';
  const { NowPulseStrip } = await import(path);
  const waitingTask = {
    ...task,
    taskId: 'run:waiting',
    title: 'Queued for review',
    stage: 'queued' as const,
    state: 'blocked',
    assignee: null,
  };
  const active = { ...board, tasks: [...board.tasks, waitingTask] };
  const html = renderToStaticMarkup(
    createElement(NowPulseStrip, {
      snapshot: { ...snapshot, buckets: { ...snapshot.buckets, active: [active] } },
    }),
  );
  for (const label of [
    'run',
    'ui',
    'reviewer',
    'codex',
    'Checking test coverage',
    'Attempt 3/4',
    'Needs Author 1',
    'Needs Triage 2',
    'Waiting on dependencies',
    'Silent 5m',
    '7m elapsed',
  ]) {
    expect(html).toContain(label);
  }
  const recentlyActive = { ...assignment, pulse: { ...assignment.pulse, silentSeconds: 299 } };
  const nodeBelowThreshold = { ...node, activeAssignments: [recentlyActive] };
  const belowThreshold = renderToStaticMarkup(
    createElement(NowPulseStrip, {
      snapshot: { ...snapshot, contributorPool: [nodeBelowThreshold] },
    }),
  );
  expect(belowThreshold).not.toContain('Silent 5m');
});

it('formats activity with structured verdicts, decisions, and commit fields', async () => {
  const event = {
    id: 'review',
    kind: 'review',
    actorId: 'reviewer',
    role: 'reviewer',
    taskId: 'run:ui',
    summary: 'reviewed task ui: NEEDS_WORK',
    detail: JSON.stringify({
      findings: [
        { severity: 'P1', title: 'Missing test' },
        { severity: 'P3', title: 'Typo' },
      ],
      baseSha: 'abcd1234',
      reviewedSha: 'bcde2345',
      hidden: { token: 'internal-field' },
    }),
    createdAt: now,
  };
  const decision = {
    ...event,
    id: 'decision',
    kind: 'task_decision',
    summary: '',
    detail: JSON.stringify({
      decisionClass: 'B',
      question: 'Which default?',
      choice: 'Reuse current settings',
      rationale: 'Preserves existing behavior',
    }),
  };
  const milestones = [
    event,
    decision,
    {
      ...event,
      id: 'plan',
      kind: 'plan_submitted',
      summary: 'proposed a plan of 2 tasks',
      detail: '• core: Core changes',
    },
  ];
  expect(crewView.formatMilestone(event)).toMatchObject({
    title: 'Review verdict',
    verdict: 'NEEDS_WORK',
    findings: { p1: 1, p2: 0, p3: 1 },
  });
  expect(crewView.formatMilestone(decision)).toMatchObject({
    title: 'Decision recorded',
    decisionClass: 'B',
  });
  const legacy = { ...event, detail: '[P1] Missing test\n- **P3:** Typo' };
  expect(crewView.formatMilestone(legacy).findings).toEqual({ p1: 1, p2: 0, p3: 1 });
  const { createElement, renderToStaticMarkup } = await viewRenderer();
  const path = '../bb-plugin-postbox/milestone-timeline.tsx';
  const { MilestoneTimeline } = await import(path);
  const html = renderToStaticMarkup(
    createElement(MilestoneTimeline, {
      events: milestones,
      summary: { shipped: 2, needsHuman: 1, reason: 'needs_decision' },
    }),
  );
  for (const label of [
    'Plan accepted',
    'NEEDS_WORK',
    'P1 1',
    'P3 1',
    'Class B',
    'Reuse current settings',
    'abcd1234',
    'bcde2345',
    '<details',
    'Shipped',
    'Needs decision',
  ]) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain('internal-field');
  expect(html).not.toContain('&quot;findings&quot;');
});
