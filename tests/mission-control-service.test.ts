import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import {
  ISSUE_METADATA_LIMITS,
  CrossCrewSummarySchema,
  RunBoardProjectionSchema,
} from '../src/contracts/mission-control';
import type { CrossCrewDependency, CrossCrewPact } from '../src/domain/cross-crew';
import type { SharedGitHubAdapter, SharedRunRecord } from '../src/domain/shared';
import type { IssueMetadataRecord } from '../src/domain/issue-metadata';
import type { CrewRun } from '../src/domain/types';
import type { QuotaWindowState, TaskDecisionRecord } from '../src/domain/wave1-types';
import { buildCrossCrewSummary } from '../src/services/mission-control';
import { makeHarness, type TestHarness } from './helpers';
import {
  envelope,
  grantInput,
  registerInput,
  scopeInput,
  sharedHarness,
  tenant,
  tokens,
} from './helpers/shared-026';
import { githubHarness } from './helpers/shared-026.github';

let h: TestHarness;
const operator = { tenantId: 'default', actorId: 'operator' };

beforeEach(async () => {
  h = await makeHarness();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.app.close();
});

async function start(brief = 'Implement the project') {
  const run = await h.services.crew.start(operator, {
    brief,
    workingContext: { repoPath: '/tmp/project' },
  });
  const planner = h.services.store.listCrewMembers(run.id).find(({ role }) => role === 'planner')!;
  return { run, planner: { ...operator, actorId: planner.id } };
}

function cancellationActivity(run: CrewRun, createdAt: string, suffix = '') {
  h.services.store.insertCrewActivity({
    id: `cancellation-${run.id}${suffix}`,
    tenantId: run.tenantId,
    crewRunId: run.id,
    kind: 'run_cancelled',
    actorId: 'operator',
    role: 'operator',
    taskId: null,
    summary: 'cancelled the run',
    detail: null,
    createdAt,
  });
}

it.each(['cancelled', 'review_iteration_cap'])(
  'terminal display projects %s without rewriting native task states or delivery evidence',
  async (reason) => {
    const { run, planner } = await start();
    await h.services.crew.submitPlan(planner, run.id, [
      { id: 'ready', description: 'Ready work' },
      { id: 'blocked', description: 'Dependent work', dependsOn: ['ready'] },
      { id: 'failed', description: 'Failed work' },
      { id: 'needs_human', description: 'Triage work' },
      { id: 'in_progress', description: 'Interrupted work' },
      { id: 'completed', description: 'Completed but unshipped work' },
      { id: 'delivered', description: 'Delivered work' },
    ]);
    const store = h.services.store;
    const now = h.clock.now().toISOString();
    const taskStates = [
      'ready',
      'blocked',
      'failed',
      'needs_human',
      'in_progress',
      'completed',
    ] as const;
    for (const task of store.listTasks(run.id)) {
      const state = taskStates.find((state) => task.id === `${run.id}:${state}`) ?? 'completed';
      store.updateTask({ ...task, state });
      store.upsertTaskAttemptGit({
        tenantId: run.tenantId,
        crewRunId: run.id,
        taskId: task.id,
        attempt: task.attempt,
        baseSha: 'a'.repeat(40),
        reviewedSha: 'b'.repeat(40),
        integratedSha: 'c'.repeat(40),
        rescueRef: null,
        updatedAt: now,
      });
    }
    store.insertReview({
      id: 'terminal-shipped-review',
      tenantId: run.tenantId,
      crewRunId: run.id,
      taskId: `${run.id}:delivered`,
      attempt: 0,
      decision: 'SHIP',
      feedback: 'Accepted delivery',
      findings: [
        {
          id: 'terminal-finding',
          severity: 'P3',
          title: 'Historical finding',
          detail: 'Retained advisory evidence',
          filePath: null,
          line: null,
          inDiff: false,
        },
      ],
      createdAt: now,
    });
    const at = now;
    // Activity remains the cancellation time even if a later record update touches the run.
    cancellationActivity(run, at);
    h.clock.advanceMs(60_000);
    const stopped = {
      ...run,
      state: 'stopped' as const,
      summary: { reason, qaCapabilities: ['unavailable-runner'] },
      updatedAt: h.clock.now().toISOString(),
    };
    store.updateCrewRun(stopped);
    const nativeTasks = store.listTasks(run.id);
    const nativeReviews = store.listReviewsForRun(run.id);

    const board = h.services.missionControl.getBoard('default', run.id);
    const kind = reason === 'cancelled' ? 'cancelled' : 'stopped';
    expect(board.terminal).toEqual({
      kind,
      reason,
      at: kind === 'cancelled' ? at : stopped.updatedAt,
      timestampSource: kind === 'cancelled' ? 'cancellation_activity' : 'run_updated_at',
    });
    expect(board).toMatchObject({
      state: 'stopped',
      bucket: 'recent_completed',
      ownerNeeded: false,
      attention: [],
      waitReason: 'none',
      horizon: { calibrating: false, estimatedRemainingSeconds: null },
      counts: {
        totalTasks: 7,
        shippedTasks: 1,
        activeTasks: 0,
        blockedTasks: 0,
        needsTriageTasks: 0,
        needsAuthorTasks: 0,
      },
    });
    expect(board.waitDiagnostic).toBeUndefined();
    for (const state of taskStates) {
      const card = board.tasks.find(({ taskId }) => taskId === `${run.id}:${state}`)!;
      expect(card).toMatchObject({
        state,
        stage: state === 'completed' ? 'in_review' : state === 'in_progress' ? 'in_dev' : 'queued',
        displayState: kind,
        ownerNeeded: false,
        attention: [],
        waitReason: 'none',
        reviewedSha: 'b'.repeat(40),
        integratedSha: 'c'.repeat(40),
      });
      expect(card.waitDiagnostic).toBeUndefined();
    }
    const delivered = board.tasks.find(({ taskId }) => taskId === `${run.id}:delivered`)!;
    expect(delivered).toMatchObject({
      state: 'completed',
      stage: 'delivered',
      findingsSummary: { p1: 0, p2: 0, p3: 1 },
      reviewedSha: 'b'.repeat(40),
      integratedSha: 'c'.repeat(40),
    });
    expect(delivered.displayState).toBeUndefined();
    expect(Value.Check(RunBoardProjectionSchema, board)).toBe(true);
    expect(h.services.missionControl.getNow('default').buckets.recentCompleted[0]).toEqual(board);
    expect(store.getCrewRun('default', run.id)).toEqual(stopped);
    expect(store.listTasks(run.id)).toEqual(nativeTasks);
    expect(store.listReviewsForRun(run.id)).toEqual(nativeReviews);
  },
);

it.each([
  { reason: 'cancelled', activity: false, kind: 'cancelled' },
  { reason: undefined, activity: false, kind: 'stopped' },
  { reason: undefined, activity: true, kind: 'cancelled' },
  { reason: '', activity: false, kind: 'stopped' },
  { reason: 'worker_exhausted', activity: true, kind: 'stopped' },
])(
  'terminal display supports stopped runs without a plan: %j',
  async ({ reason, activity, kind }) => {
    const { run } = await start();
    const activityAt = h.clock.now().toISOString();
    if (activity) {
      cancellationActivity(run, '2025-01-01T00:00:00.000Z', '-old');
      cancellationActivity(run, activityAt);
      cancellationActivity(run, 'invalid-timestamp', '-invalid');
    }
    h.clock.advanceMs(120_000);
    const updatedAt = h.clock.now().toISOString();
    h.services.store.updateCrewRun({
      ...run,
      state: 'stopped',
      summary: reason === undefined ? null : { reason },
      updatedAt,
    });
    const board = h.services.missionControl.getBoard('default', run.id);
    const fromActivity = activity && kind === 'cancelled';
    expect(board.terminal).toEqual({
      kind,
      reason: reason || (fromActivity ? 'cancelled' : null),
      at: fromActivity ? activityAt : updatedAt,
      timestampSource: fromActivity ? 'cancellation_activity' : 'run_updated_at',
    });
    expect(board).toMatchObject({
      state: 'stopped',
      stage: 'clarifying',
      waitReason: 'none',
      tasks: [],
      horizon: { calibrating: false, estimatedRemainingSeconds: null },
    });
    expect(board.waitDiagnostic).toBeUndefined();
  },
);

it('terminal display sanitizes the retained reason and ignores old cancellations on active runs', async () => {
  const { run, planner } = await start();
  await h.services.crew.submitPlan(planner, run.id, [
    { id: 'a', description: 'Ready work' },
    { id: 'b', description: 'Dependent work', dependsOn: ['a'] },
    { id: 'c', description: 'Triage work' },
    { id: 'd', description: 'Review work' },
  ]);
  const store = h.services.store;
  for (const task of store.listTasks(run.id)) {
    if (task.id.endsWith(':c')) store.updateTask({ ...task, state: 'failed' });
    if (task.id.endsWith(':d')) store.updateTask({ ...task, state: 'completed' });
  }
  const current = store.getCrewRun('default', run.id)!;
  cancellationActivity(run, run.createdAt);
  store.updateCrewRun({ ...current, summary: { reason: 'cancelled' } });
  const active = h.services.missionControl.getBoard('default', run.id);
  expect(active.terminal).toBeUndefined();
  expect(active.tasks.every((card) => card.displayState === undefined)).toBe(true);
  expect(active.horizon.calibrating).toBe(true);
  expect(active.counts).toMatchObject({ activeTasks: 1, blockedTasks: 1, needsTriageTasks: 1 });
  expect(active.tasks.map(({ waitReason }) => waitReason)).toEqual([
    'waiting_on_worker_slot',
    'waiting_on_dependencies',
    'waiting_on_operator_triage',
    'waiting_on_reviewer_slot',
  ]);
  expect(Value.Check(RunBoardProjectionSchema, active)).toBe(true);

  store.updateCrewRun({
    ...current,
    state: 'stopped',
    summary: { reason: 'operator_stop Bearer terminal-secret /home/private/terminal' },
  });
  const stopped = h.services.missionControl.getBoard('default', run.id);
  expect(stopped.terminal).toMatchObject({ kind: 'stopped', timestampSource: 'run_updated_at' });
  expect(stopped.terminal?.reason).toContain('operator_stop');
  expect(JSON.stringify(stopped.terminal)).not.toContain('terminal-secret');
  expect(JSON.stringify(stopped.terminal)).not.toContain('/home/private/terminal');
});

it('projects scoped decisions, current-attempt Git evidence, and sanitized local quota state', async () => {
  const { run, planner } = await start();
  await h.services.crew.submitPlan(planner, run.id, [
    { id: 'a', description: 'Implement' },
    { id: 'b', description: 'Review' },
  ]);
  const store = h.services.store;
  const taskId = `${run.id}:a`;
  const otherTaskId = `${run.id}:b`;
  const worker = store.listCrewMembers(run.id).find(({ role }) => role === 'worker')!;
  const now = h.clock.now().toISOString();
  const scope = { tenantId: 'default', crewRunId: run.id };
  const decision: TaskDecisionRecord = {
    ...scope,
    id: 'decision-a1',
    taskId,
    decisionClass: 'B',
    question: 'Bearer private-decision',
    choice: 'Reuse the existing service',
    rationale: 'Established default',
    alternativesRejected: [],
    decidedBy: worker.id,
    createdAt: now,
  };
  store.insertTaskDecision(decision);
  store.insertTaskDecision({ ...decision, id: 'decision-a2' });
  store.insertTaskDecision({ ...decision, id: 'decision-other', taskId: otherTaskId });
  store.insertTaskDecision({ ...decision, id: 'decision-run', taskId: null });
  store.insertTaskDecision({ ...decision, id: 'decision-tenant', tenantId: 'other' });
  store.insertTaskDecision({ ...decision, id: 'decision-previous-run', crewRunId: 'other-run' });
  const reviewedSha = 'a'.repeat(40);
  const integratedSha = 'b'.repeat(40);
  const charterSha256 = 'c'.repeat(64);
  const git = {
    ...scope,
    baseBranch: 'main',
    baseSha: reviewedSha,
    integrationBranch: 'crew/work',
    integrationSha: integratedSha,
    updatedAt: now,
  };
  store.upsertRunGitState({ ...git, charterSha256 });
  store.upsertRunGitState({ ...git, tenantId: 'other', charterSha256: 'd'.repeat(64) });
  const attempt = {
    ...scope,
    taskId,
    attempt: 0,
    baseSha: reviewedSha,
    reviewedSha,
    integratedSha,
    rescueRef: 'refs/private',
    updatedAt: now,
  };
  store.upsertTaskAttemptGit(attempt);
  store.upsertTaskAttemptGit({ ...attempt, attempt: 1, reviewedSha: 'd'.repeat(40) });
  store.upsertTaskAttemptGit({ ...attempt, tenantId: 'other', integratedSha: 'e'.repeat(40) });
  store.upsertTaskAttemptGit({
    ...attempt,
    taskId: otherTaskId,
    reviewedSha: 'Bearer bad-sha',
    integratedSha: '/home/private/sha',
  });
  const quota: QuotaWindowState = {
    provider: 'bb',
    state: 'paused_limit',
    utilizationPct: 99,
    resetsAt: '2026-01-01T00:10:00.000Z',
    reason: 'Reset pending API_TOKEN=private-quota /home/private/quota',
    updatedAt: now,
  };
  store.upsertSlotQuotaState('default', worker.id, quota);
  store.upsertSlotQuotaState('default', worker.id, {
    ...quota,
    provider: 'codex',
    state: 'soft_throttle',
    resetsAt: 'Bearer private-reset',
    reason: null,
  });
  store.upsertSlotQuotaState('default', worker.id, {
    ...quota,
    provider: 'claude-code',
    updatedAt: '/home/private/update',
  });
  store.upsertSlotQuotaState('other', worker.id, {
    ...quota,
    provider: 'codex',
    reason: 'OTHER_TENANT',
  });

  const board = h.services.missionControl.getBoard('default', run.id);
  expect(board.charterSha256).toBe(charterSha256);
  expect(board.tasks).toMatchObject([
    { taskId, decisionsCount: 2, reviewedSha, integratedSha },
    { taskId: otherTaskId, decisionsCount: 1, reviewedSha: null, integratedSha: null },
  ]);
  const snapshot = h.services.missionControl.getNow('default');
  expect(snapshot.contributorPool.find(({ nodeId }) => nodeId === worker.id)).toMatchObject({
    state: 'paused_limit',
    quotaStates: [
      { ...quota, reason: 'Reset pending API_TOKEN=[redacted] [redacted path]' },
      { ...quota, provider: 'codex', state: 'soft_throttle', resetsAt: null, reason: null },
    ],
  });
  expect(snapshot.attentionCounts.hibernatingSlots).toBe(1);
  const serialized = JSON.stringify(snapshot);
  for (const secret of [
    'private-decision',
    'private-quota',
    'private-reset',
    'OTHER_TENANT',
    'refs/private',
    'bad-sha',
    '/home/private',
  ])
    expect(serialized).not.toContain(secret);
});

it('projects shared session quotas within authorized repository scopes', async () => {
  const shared = await githubHarness();
  try {
    await shared.bootstrap();
    await shared.services.shared!.execute('admit', tokens.operator, {
      ...envelope('observability-shared-admission'),
      scopeId: 'scope',
      parentIssueId: '30',
      parentIssueNumber: 1,
    });
    await shared.services.shared!.execute('grant_put', tokens.contributor, grantInput());
    const session = (await shared.services.shared!.execute('host_register', tokens.contributor, {
      ...registerInput(),
      provider: 'codex',
    })) as { sessionId: string };
    const quota: QuotaWindowState = {
      provider: 'codex',
      state: 'paused_limit',
      utilizationPct: 100,
      resetsAt: '2026-01-01T01:00:00.000Z',
      reason: 'Provider quota',
      updatedAt: shared.clock.now().toISOString(),
    };
    shared.store.upsertSlotQuotaState(tenant, session.sessionId, quota);
    const mission = shared.services.missionControl;
    expect(mission.getNow(tenant, {}, new Set(['scope'])).contributorPool).toMatchObject([
      { nodeId: session.sessionId, state: 'paused_limit', quotaStates: [quota] },
    ]);
    expect(mission.getNow(tenant, {}, new Set(['other-scope'])).contributorPool).toEqual([]);
  } finally {
    await shared.close();
  }
});

it('projects dependency waves, exact waits, sanitized text, and silence from live local assignments', async () => {
  const { run, planner } = await start('Build /home/private/repo Bearer super-secret-auth');
  await h.services.crew.submitPlan(planner, run.id, [
    {
      id: 'a',
      description:
        'Edit src/app.ts with API_TOKEN=private-value API_KEY=standalone-key BB_SESSION=session-secret ../outside/private.txt',
    },
    { id: 'b', description: 'Add tests' },
    { id: 'c', description: 'Integrate', dependsOn: ['a', 'b'] },
  ]);
  const store = h.services.store;
  const member = store.listCrewMembers(run.id).find(({ role }) => role === 'worker')!;
  const caller = { ...operator, actorId: member.id };
  const assigned = h.services.crew.claimTask(caller, run.id)!;
  h.services.presence.heartbeat(caller, undefined, {
    phase: 'editing',
    summary: 'Editing src/app.ts',
  });
  h.clock.advanceMs(300_000);
  h.services.presence.heartbeat(caller);
  h.services.config.maxWorkers = store.countLiveCrewWorkers('default');
  const snapshot = h.services.missionControl.getNow('default');
  const board = snapshot.buckets.active[0]!;
  expect(board).toMatchObject({
    sourceKind: 'local_crew',
    runId: run.id,
    currentWave: 1,
    totalWaves: 2,
    horizon: { calibrating: true, estimatedRemainingSeconds: null },
  });
  expect(board.tasks.find((task) => task.taskId === assigned.id)).toMatchObject({
    stage: 'in_dev',
    assignee: { pulse: { phase: 'editing', silentSeconds: 300, isSilent: true } },
  });
  const wait = board.tasks.find(({ taskId }) => taskId === `${run.id}:c`)!;
  expect(wait).toMatchObject({
    waveIndex: 2,
    waitReason: 'waiting_on_dependencies',
    waitDiagnostic: { code: 'waiting_dependencies', dependencyIds: [`${run.id}:a`, `${run.id}:b`] },
  });
  // A same-role idle worker can claim immediately. Busy every worker to exercise the cap.
  for (const worker of store
    .listCrewMembers(run.id)
    .filter((entry) => entry.role === 'worker' && entry.id !== member.id))
    store.updateCrewMember({ ...worker, state: 'finished' });
  h.services.config.maxWorkers = store.countLiveCrewWorkers('default');
  expect(
    h.services.missionControl
      .getNow('default')
      .buckets.active[0]?.tasks.find(({ state }) => state === 'ready'),
  ).toMatchObject({
    waitDiagnostic: {
      code: 'global_member_cap',
      detail: `${h.services.config.maxWorkers} of ${h.services.config.maxWorkers} global member slots in use`,
    },
  });
  expect(snapshot.attentionCounts.silentSlots).toBeGreaterThan(0);
  const encoded = JSON.stringify(snapshot);
  for (const privateText of [
    '/home/private/repo',
    'super-secret-auth',
    'private-value',
    'standalone-key',
    'session-secret',
    '../outside/private.txt',
  ]) {
    expect(encoded).not.toContain(privateText);
  }
  expect(encoded).toContain('Editing src/app.ts');
  expect(
    h.services.missionControl.getNow('default', { projectPath: '/not-this-project' }).buckets
      .active,
  ).toEqual([]);
  expect(() => h.services.missionControl.getBoard('other-tenant', run.id)).toThrow('run not found');
});

it('keeps owner and triage pauses visible, tracks recency, and summarizes shipped review rounds', async () => {
  const { run, planner } = await start();
  await h.services.crew.submitPlan(planner, run.id, [{ id: 'a', description: 'Implement' }]);
  const members = h.services.store.listCrewMembers(run.id);
  const worker = { ...operator, actorId: members.find(({ role }) => role === 'worker')!.id };
  const reviewer = { ...operator, actorId: members.find(({ role }) => role === 'reviewer')!.id };
  const task = h.services.crew.claimTask(worker, run.id)!;
  h.clock.advanceMs(60_000);
  await h.services.crew.reportOutcome(worker, run.id, task.id, 'completed');
  h.clock.advanceMs(30_000);
  await h.services.crew.submitReview(
    reviewer,
    run.id,
    task.id,
    'SHIP',
    JSON.stringify({ findings: [{ severity: 'P3', title: 'Spelling' }] }),
  );
  expect(h.services.missionControl.getBoard('default', run.id).tasks[0]).toMatchObject({
    stage: 'delivered',
    findingsSummary: { p1: 0, p2: 0, p3: 1 },
  });
  const now = h.clock.now().toISOString();
  h.services.store.insertCrewRun({
    ...run,
    id: 'z-triage',
    state: 'paused',
    updatedAt: now,
    summary: { ownerNeeded: false, reason: 'needs_decision' },
  });
  h.services.store.insertCrewRun({
    ...run,
    id: 'a-owner',
    state: 'paused',
    updatedAt: now,
    summary: { reason: 'needs_decision' },
  });
  h.services.store.insertCrewRun({
    ...run,
    id: 'acknowledged',
    state: 'failed',
    updatedAt: now,
    summary: { acknowledged: true },
  });
  const snapshot = h.services.missionControl.getNow('default');
  expect(
    snapshot.buckets.needsAttention.map(({ runId, ownerNeeded }) => [runId, ownerNeeded]),
  ).toEqual([
    ['a-owner', true],
    ['z-triage', false],
  ]);
  expect(snapshot.buckets.recentCompleted.map(({ runId }) => runId)).toEqual([run.id]);
  expect(snapshot.buckets.historyCount).toBe(1);
  expect(h.services.missionControl.getStats('default')).toMatchObject({
    totalRuns: 4,
    shippedTasks: 1,
    meanReviewRoundsPerShippedTask: 1,
    stepBackCount: 0,
  });
});

it('calibrates from three shipped tasks and adds remaining dependency waves', async () => {
  for (const seconds of [30, 60, 90]) {
    const { run, planner } = await start();
    await h.services.crew.submitPlan(planner, run.id, [{ id: 'a', description: 'Implement' }]);
    const members = h.services.store.listCrewMembers(run.id);
    const worker = { ...operator, actorId: members.find(({ role }) => role === 'worker')!.id };
    const reviewer = { ...operator, actorId: members.find(({ role }) => role === 'reviewer')!.id };
    const task = h.services.crew.claimTask(worker, run.id)!;
    h.clock.advanceMs(seconds * 1000);
    await h.services.crew.reportOutcome(worker, run.id, task.id, 'completed');
    h.clock.advanceMs(30_000);
    await h.services.crew.submitReview(reviewer, run.id, task.id, 'SHIP', 'Checked');
  }
  const { run, planner } = await start();
  await h.services.crew.submitPlan(planner, run.id, [
    { id: 'a', description: 'Implement' },
    { id: 'b', description: 'Integrate', dependsOn: ['a'] },
    { id: 'independent', description: 'Independent change' },
  ]);
  const { horizon } = h.services.missionControl.getBoard('default', run.id);
  expect(horizon).toMatchObject({ calibrating: false, estimatedRemainingSeconds: 180 });
  expect(horizon.stageTelemetry).toContainEqual({
    stage: 'in_dev',
    sampleCount: 3,
    medianSeconds: 60,
    p90Seconds: 90,
  });
  const worker = h.services.store.listCrewMembers(run.id).find(({ role }) => role === 'worker')!;
  const caller = { ...operator, actorId: worker.id };
  const current = h.services.crew.claimTask(caller, run.id)!;
  expect(current.id).toBe(`${run.id}:a`);
  await h.services.crew.reportOutcome(caller, run.id, current.id, 'completed');
  expect(
    h.services.missionControl.getBoard('default', run.id).horizon.estimatedRemainingSeconds,
  ).toBe(120);
});

function crossCrewFixture(scope = 'scope', currentTenant = tenant) {
  const store = h.services.store;
  const nowMs = h.clock.now().getTime();
  const now = h.clock.now().toISOString();
  const at = (hours: number) => new Date(nowMs + hours * 3_600_000).toISOString();
  const seed = (runId: string, scopeId = scope, tenantId = currentTenant) => {
    if (!store.getTenant(tenantId))
      store.insertTenant({ id: tenantId, name: tenantId, createdAt: now });
    store.insertCrewRun({
      id: runId,
      tenantId,
      brief: 'Private full brief',
      workingContext: { repoPath: '/tmp/project', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
      state: 'executing',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    const metadata: SharedRunRecord = {
      tenantId,
      runId,
      scopeId,
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
    };
    store.putSharedRun(metadata);
    return metadata;
  };
  const run = seed('current-run');
  seed('peer-run');
  const pact = (pactId: string, overrides: Partial<CrossCrewPact> = {}): CrossCrewPact =>
    ({
      pactId,
      tenantId: currentTenant,
      scopeId: scope,
      proposerRunId: run.runId,
      targetRunId: 'peer-run',
      kind: 'sequence',
      terms: { reason: 'PRIVATE_PACT_TERMS Bearer hidden-value', dependencies: [] },
      arbiterMode: 'hybrid',
      state: 'proposed',
      round: 1,
      expiresAt: at(1),
      createdAt: at(-48),
      updatedAt: now,
      decidedBy: 'PRIVATE_DECIDER',
      ...overrides,
    }) as CrossCrewPact;
  const dependency = (
    depId: string,
    overrides: Partial<CrossCrewDependency> = {},
  ): CrossCrewDependency => ({
    depId,
    tenantId: currentTenant,
    scopeId: scope,
    dependentRunId: run.runId,
    upstreamRunId: 'peer-run',
    gitMode: 'wait_only',
    state: 'waiting',
    createdAt: at(-48),
    updatedAt: now,
    satisfiedBranch: 'PRIVATE_BRANCH',
    satisfiedSha: 'PRIVATE_SHA',
    ...overrides,
  });
  const read = (metadata: SharedRunRecord = run) => buildCrossCrewSummary(store, metadata, nowMs);
  return { store, now, nowMs, at, run, seed, pact, dependency, read };
}

it('cross-crew groups distinct tasks and run-wide dependencies after deduplicating ledger reads', () => {
  const { store, run, seed, dependency, read } = crossCrewFixture();
  seed('other-peer');
  const rows = [
    dependency('task-a-1', { dependentTaskId: 'task-a', upstreamTaskId: 'upstream-a' }),
    dependency('task-a-2', { dependentTaskId: 'task-a', upstreamTaskId: 'upstream-b' }),
    dependency('task-b', { dependentTaskId: 'task-b' }),
    dependency('run-wide-a'),
    dependency('run-wide-b', { upstreamTaskId: 'upstream-a' }),
    dependency('other-peer-task', { upstreamRunId: 'other-peer', dependentTaskId: 'task-a' }),
  ];
  const expected = [
    {
      peerRunId: 'other-peer',
      direction: 'upstream',
      gitMode: 'wait_only',
      state: 'waiting',
      dependentTaskCount: 1,
      runWideDependencyCount: 0,
    },
  ];
  for (const direction of ['downstream', 'upstream'] as const) {
    for (const gitMode of ['rebase_onto_peer', 'wait_only'] as const) {
      for (const state of ['satisfied', 'upstream_failed', 'waiting'] as const) {
        const baseGroup =
          direction === 'upstream' && gitMode === 'wait_only' && state === 'waiting';
        if (!baseGroup)
          rows.push(
            dependency(`${direction}-${gitMode}-${state}`, {
              dependentRunId: direction === 'upstream' ? run.runId : 'peer-run',
              upstreamRunId: direction === 'upstream' ? 'peer-run' : run.runId,
              dependentTaskId: 'task-a',
              gitMode,
              state,
            }),
          );
        expected.push({
          peerRunId: 'peer-run',
          direction,
          gitMode,
          state,
          dependentTaskCount: baseGroup ? 2 : 1,
          runWideDependencyCount: baseGroup ? 2 : 0,
        });
      }
    }
  }
  const query = vi
    .spyOn(store, 'listCrossCrewDependencies')
    .mockReturnValue([...rows, rows[0]!, rows[3]!].reverse());
  const summary = read()!;
  expect(summary.dependencyGroups).toEqual(expected);
  expect(summary.dependencies).toHaveLength(rows.length);
  expect(summary.dependencies.map(({ depId }) => depId)).toEqual(
    rows.map(({ depId }) => depId).sort(),
  );
  expect(summary.dependencies.find(({ depId }) => depId === 'task-a-1')).toEqual({
    depId: 'task-a-1',
    peerRunId: 'peer-run',
    direction: 'upstream',
    gitMode: 'wait_only',
    state: 'waiting',
  });
  expect(Value.Check(CrossCrewSummarySchema, summary)).toBe(true);
  query.mockReturnValue([...rows, rows[3]!, rows[0]!]);
  expect(read()).toEqual(summary);
});

it.each([49, 50, 51])(
  'cross-crew applies the group display limit after counting all rows across %s peers',
  (peerCount) => {
    const { store, seed, dependency, read } = crossCrewFixture();
    const rows: CrossCrewDependency[] = [];
    const expected = [];
    for (let peerIndex = 0; peerIndex < peerCount; peerIndex += 1) {
      const peerRunId = `group-peer-${String(peerIndex).padStart(3, '0')}`;
      seed(peerRunId);
      const taskCount = peerIndex === 0 ? 60 : 1;
      for (let taskIndex = 0; taskIndex < taskCount; taskIndex += 1)
        rows.push(
          dependency(`${peerRunId}-dep-${String(taskIndex).padStart(3, '0')}`, {
            upstreamRunId: peerRunId,
            dependentTaskId: `task-${taskIndex}`,
          }),
        );
      rows.push(dependency(`${peerRunId}-run-wide`, { upstreamRunId: peerRunId }));
      expected.push({
        peerRunId,
        direction: 'upstream',
        gitMode: 'wait_only',
        state: 'waiting',
        dependentTaskCount: taskCount,
        runWideDependencyCount: 1,
      });
    }
    const query = vi.spyOn(store, 'listCrossCrewDependencies').mockReturnValue([...rows].reverse());
    const summary = read()!;
    expect(summary.dependencyGroups).toEqual(expected.slice(0, 50));
    expect(summary.dependencies).toHaveLength(50);
    expect(summary.dependencies.every(({ peerRunId }) => peerRunId === 'group-peer-000')).toBe(
      true,
    );
    query.mockReturnValue(rows);
    expect(read()).toEqual(summary);
  },
);

it('cross-crew keeps internal task references private and never counts malformed references as run-wide', () => {
  const { store, dependency, read } = crossCrewFixture();
  const rows = [
    dependency('valid-task', { dependentTaskId: 'private/task-reference' }),
    dependency('repeated-task', { dependentTaskId: 'private/task-reference' }),
    dependency('run-wide'),
    ...['', null, 123, {}, 'x'.repeat(129)].map((dependentTaskId, index) =>
      dependency(`malformed-task-${index}`, { dependentTaskId } as Partial<CrossCrewDependency>),
    ),
  ];
  vi.spyOn(store, 'listCrossCrewDependencies').mockReturnValue(rows);
  const summary = read()!;
  expect(summary.dependencies).toHaveLength(rows.length);
  expect(summary.dependencyGroups).toEqual([
    {
      peerRunId: 'peer-run',
      direction: 'upstream',
      gitMode: 'wait_only',
      state: 'waiting',
      dependentTaskCount: 1,
      runWideDependencyCount: 1,
    },
  ]);
  expect(JSON.stringify(summary)).not.toContain('private/task-reference');
  expect(JSON.stringify(summary)).not.toContain('dependentTaskId');
});

it.each(['fresh', 'stale', 'absent'] as const)(
  'cached issue service projections are store-only with %s entries',
  async (cacheState) => {
    const shared = await sharedHarness('memory', { inProcess: true });
    try {
      const { store, services, clock } = shared;
      const now = clock.now().toISOString();
      store.putSharedScope({
        ...scopeInput(),
        tenantId: tenant,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      });
      const seed = (id: string, issueNumber: number) => {
        store.insertCrewRun({
          id,
          tenantId: tenant,
          brief: `Authored ${id} title`,
          workingContext: { repoPath: '/private/worktree', isolation: 'shared' },
          config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
          state: 'executing',
          summary: null,
          createdAt: now,
          updatedAt: now,
        });
        store.putSharedRun({
          tenantId: tenant,
          runId: id,
          scopeId: 'scope',
          parentIssueId: String(30 + issueNumber),
          planningAttempt: 0,
          planningState: 'planned',
          projectionState: 'confirmed',
          projection: { parentIssueNumber: issueNumber, tasks: {}, intents: [] },
          taskLabels: {},
          memberIdentities: [],
        });
      };
      seed('cached-current', 1);
      seed('cached-peer', 2);
      store.putCrossCrewDependency({
        tenantId: tenant,
        scopeId: 'scope',
        depId: 'cached-dependency',
        dependentRunId: 'cached-current',
        upstreamRunId: 'cached-peer',
        gitMode: 'wait_only',
        state: 'waiting',
        satisfiedBranch: 'PRIVATE_LEDGER_BRANCH',
        satisfiedSha: 'PRIVATE_LEDGER_SHA',
        createdAt: now,
        updatedAt: now,
      });
      const records: IssueMetadataRecord[] = [1, 2].map((issueNumber) => ({
        tenantId: tenant,
        integrationId: 'integration',
        installationId: '10',
        repositoryId: '20',
        issueNumber,
        issueId: String(30 + issueNumber),
        title: `Cached issue ${issueNumber}`,
        state: 'open',
        htmlUrl: `https://github.com/owner/repo/issues/${issueNumber}`,
        labels: ['bug', 'review'],
        bodyExcerpt: `Issue ${issueNumber} description`,
        fetchedAt: now,
        nextRefreshAt: new Date(
          clock.now().getTime() + (cacheState === 'stale' ? -1 : 60_000),
        ).toISOString(),
      }));
      if (cacheState !== 'absent') records.forEach((record) => store.putIssueMetadata(record));
      const githubCalls = vi.fn(() => {
        throw new Error('Read projections must not call GitHub');
      });
      services.config.shared!.github = new Proxy({} as SharedGitHubAdapter, { get: githubCalls });
      const write = vi.spyOn(store, 'putIssueMetadata');
      const refresh = vi.spyOn(store, 'listDueIssueMetadata');
      const scopes = new Set(['scope']);
      for (let read = 0; read < 3; read += 1) {
        const board = services.missionControl.getBoard(tenant, 'cached-current', scopes);
        const snapshot = services.missionControl.getNow(tenant, {}, scopes);
        const projected = [...snapshot.buckets.active, ...snapshot.buckets.needsAttention].find(
          ({ runId }) => runId === 'cached-current',
        );
        for (const result of [board, projected!]) {
          expect(result.title).toBe('Authored cached-current title');
          expect(result.crossCrew?.dependencies[0]).toMatchObject({
            peerDisplay: {
              runId: 'cached-peer',
              repo: 'owner/repo',
              issueNumber: 2,
              issueUrl: 'https://github.com/owner/repo/issues/2',
            },
          });
          if (cacheState === 'absent') {
            expect(result.github).not.toHaveProperty('issueMetadata');
            expect(result.crossCrew?.dependencies[0]?.peerDisplay).not.toHaveProperty(
              'issueMetadata',
            );
          } else {
            expect(result.github).toMatchObject({
              issueMetadata: {
                title: 'Cached issue 1',
                bodyExcerpt: 'Issue 1 description',
                fetchedAt: now,
              },
            });
            expect(result.crossCrew?.dependencies[0]?.peerDisplay).toMatchObject({
              issueMetadata: { title: 'Cached issue 2', labels: ['bug', 'review'] },
            });
          }
          expect(Value.Check(RunBoardProjectionSchema, result)).toBe(true);
          const serialized = JSON.stringify(result);
          for (const field of [
            'nextRefreshAt',
            'issueId',
            'integrationId',
            'installationId',
            'repositoryId',
            'PRIVATE_LEDGER',
          ])
            expect(serialized).not.toContain(field);
        }
      }
      expect(githubCalls).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      await shared.close();
    }
  },
);

it('cached peer display bounds prose and revalidates every cache identity field', () => {
  const { store, now, run, pact, dependency, read } = crossCrewFixture();
  store.putSharedScope({
    ...scopeInput(),
    tenantId: tenant,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  store.putSharedRun({
    ...store.getSharedRun(tenant, 'peer-run')!,
    parentIssueId: '32',
    projection: { parentIssueNumber: 2, tasks: {}, intents: [] },
  });
  store.putCrossCrewPact(pact('preview-pact'));
  store.putCrossCrewDependency(dependency('preview-dependency'));
  const metadata = {
    ...run,
    crossCrewConflictWarnings: [{ peerRunId: 'peer-run', paths: [], reportedAt: now }],
  };
  const record: IssueMetadataRecord = {
    tenantId: tenant,
    integrationId: 'integration',
    installationId: '10',
    repositoryId: '20',
    issueNumber: 2,
    issueId: '32',
    title: 'Cached title '.repeat(100),
    state: 'closed',
    htmlUrl: 'https://github.com/owner/repo/issues/2',
    labels: Array.from({ length: 30 }, (_, index) => `${index} ${'label '.repeat(20)}`),
    bodyExcerpt:
      'Bearer PRIVATE_CREDENTIAL /private/path https://private.example\n' + 'x'.repeat(5000),
    fetchedAt: now,
    nextRefreshAt: now,
  };
  store.putIssueMetadata(record);
  const summary = read(metadata)!;
  const entries = [
    ...summary.pacts,
    ...summary.dependencies,
    ...summary.dependencyGroups!,
    ...summary.conflictWarnings,
  ];
  expect(entries).toHaveLength(4);
  for (const entry of entries) {
    const preview = entry.peerDisplay!.issueMetadata!;
    expect(preview.title.length).toBe(ISSUE_METADATA_LIMITS.titleLength);
    expect(preview.labels).toHaveLength(ISSUE_METADATA_LIMITS.labels);
    expect(preview.labels.every((label) => label.length <= ISSUE_METADATA_LIMITS.labelLength)).toBe(
      true,
    );
    expect(preview.bodyExcerpt.length).toBeLessThanOrEqual(ISSUE_METADATA_LIMITS.bodyExcerptLength);
    expect(preview.bodyExcerpt).not.toContain('PRIVATE_CREDENTIAL');
    expect(preview.bodyExcerpt).not.toContain('/private/path');
    expect(preview.bodyExcerpt).not.toContain('https://private.example');
  }
  expect(Value.Check(CrossCrewSummarySchema, summary)).toBe(true);
  const cache = vi.spyOn(store, 'getIssueMetadata');
  for (const override of [
    { tenantId: 'foreign-tenant' },
    { integrationId: 'foreign-integration' },
    { installationId: 'foreign-installation' },
    { repositoryId: 'foreign-repository' },
    { issueNumber: 3 },
    { issueId: 'foreign-issue' },
    { htmlUrl: 'https://github.com/foreign/repo/issues/2' },
    { htmlUrl: 'https://github.com/owner/repo/issues/2?private=value' },
    { fetchedAt: '2026-02-31T00:00:00.000Z' },
  ]) {
    cache.mockReturnValue({ ...record, ...override });
    const result = read(metadata)!;
    for (const entry of [
      ...result.pacts,
      ...result.dependencies,
      ...result.dependencyGroups!,
      ...result.conflictWarnings,
    ]) {
      expect(entry.peerDisplay).toEqual({
        runId: 'peer-run',
        repo: 'owner/repo',
        issueNumber: 2,
        issueUrl: 'https://github.com/owner/repo/issues/2',
      });
    }
  }
});

it('cached peer lookups occur only after tenant and scope membership validation', () => {
  const { store, now, seed, pact, read } = crossCrewFixture();
  store.putSharedScope({
    ...scopeInput(),
    tenantId: tenant,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  });
  for (const [runId, scopeId, tenantId] of [
    ['wrong-scope', 'foreign-scope', tenant],
    ['wrong-tenant', 'scope', 'shared:foreign'],
  ] as const) {
    store.putSharedRun({
      ...seed(runId, scopeId, tenantId),
      projection: { parentIssueNumber: 2, tasks: {}, intents: [] },
    });
    store.putCrossCrewPact(pact(`pact-${runId}`, { targetRunId: runId }));
  }
  const lookup = vi.spyOn(store, 'getIssueMetadata');
  expect(read()).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
});

it.each([
  { scopeId: 'owner/repository', tenantId: tenant },
  { scopeId: 'owner/credential-store', tenantId: 'shared:release/team' },
  { scopeId: 'owner/repository', tenantId: 'shared:credentials-team' },
])(
  'cross-crew reads repository scope $scopeId in tenant $tenantId without emitting lookup keys',
  ({ scopeId, tenantId }) => {
    const { store, run, seed, now, pact, dependency, read } = crossCrewFixture(scopeId, tenantId);
    const otherScopeId = 'owner/another-repository';
    seed('foreign-peer', otherScopeId);
    store.putCrossCrewPact(pact('visible-pact'));
    store.putCrossCrewPact(pact('wrong-scope-pact', { scopeId: otherScopeId }));
    store.putCrossCrewPact(pact('wrong-peer-pact', { targetRunId: 'foreign-peer' }));
    store.putCrossCrewDependency(dependency('visible-dep'));
    store.putCrossCrewDependency(dependency('wrong-scope-dep', { scopeId: otherScopeId }));
    store.putCrossCrewDependency(dependency('wrong-peer-dep', { upstreamRunId: 'foreign-peer' }));
    const pactQuery = vi.spyOn(store, 'listCrossCrewPacts');
    const depQuery = vi.spyOn(store, 'listCrossCrewDependencies');
    const summary = read({
      ...run,
      ...{
        crossCrewConflictWarnings: [
          { peerRunId: 'peer-run', paths: ['src/a.ts'], reportedAt: now },
          { peerRunId: 'foreign-peer', paths: ['src/hidden.ts'], reportedAt: now },
        ],
      },
    });
    expect(summary).toEqual({
      pacts: [
        {
          pactId: 'visible-pact',
          kind: 'sequence',
          state: 'proposed',
          round: 1,
          peerRunId: 'peer-run',
          expiresAt: pact('visible-pact').expiresAt,
        },
      ],
      dependencies: [
        {
          depId: 'visible-dep',
          direction: 'upstream',
          peerRunId: 'peer-run',
          gitMode: 'wait_only',
          state: 'waiting',
        },
      ],
      dependencyGroups: [
        {
          peerRunId: 'peer-run',
          direction: 'upstream',
          gitMode: 'wait_only',
          state: 'waiting',
          dependentTaskCount: 0,
          runWideDependencyCount: 1,
        },
      ],
      conflictWarnings: [{ peerRunId: 'peer-run', paths: ['src/a.ts'], reportedAt: now }],
    });
    expect(pactQuery).toHaveBeenCalledTimes(1);
    expect(pactQuery).toHaveBeenCalledWith(tenantId, scopeId, { runId: run.runId });
    expect(depQuery).toHaveBeenCalledTimes(2);
    expect(depQuery).toHaveBeenCalledWith(tenantId, scopeId, { dependentRunId: run.runId });
    expect(depQuery).toHaveBeenCalledWith(tenantId, scopeId, { upstreamRunId: run.runId });
    expect(JSON.stringify(summary)).not.toContain(tenantId);
    expect(JSON.stringify(summary)).not.toContain(scopeId);
  },
);

it('cross-crew rejects malformed internal lookup keys before reading either ledger', () => {
  const { store, run, read } = crossCrewFixture();
  const memberLookup = vi.spyOn(store, 'getSharedRun');
  const pactQuery = vi.spyOn(store, 'listCrossCrewPacts');
  const depQuery = vi.spyOn(store, 'listCrossCrewDependencies');
  for (const field of ['tenantId', 'scopeId'] as const) {
    for (const value of ['', 'x'.repeat(129), null, 123]) {
      expect(read({ ...run, [field]: value } as SharedRunRecord)).toBeUndefined();
    }
  }
  expect(memberLookup).not.toHaveBeenCalled();
  expect(pactQuery).not.toHaveBeenCalled();
  expect(depQuery).not.toHaveBeenCalled();
});

it('cross-crew includes live and recent terminal pacts and deduplicates both dependency directions', () => {
  const { store, at, run, pact, dependency, read } = crossCrewFixture();
  const pacts = [
    pact('a-proposed'),
    pact('b-countered', {
      state: 'countered',
      round: 2,
      proposerRunId: 'peer-run',
      targetRunId: run.runId,
    }),
    pact('c-accepted', { state: 'accepted', expiresAt: at(-48), updatedAt: at(-48) }),
    pact('d-rejected', { state: 'rejected', updatedAt: at(-24) }),
    pact('e-escalated', { state: 'escalated', updatedAt: at(-23) }),
    pact('f-superseded', { state: 'superseded' }),
  ];
  for (const row of [...pacts].reverse()) store.putCrossCrewPact(row);
  for (const state of ['rejected', 'escalated', 'superseded'] as const)
    store.putCrossCrewPact(pact(`old-${state}`, { state, updatedAt: at(-24 - 1 / 3_600_000) }));
  store.putCrossCrewPact(pact('future-terminal', { state: 'rejected', updatedAt: at(1) }));
  const deps = [
    dependency('a-waiting'),
    dependency('b-satisfied', {
      state: 'satisfied',
      dependentRunId: 'peer-run',
      upstreamRunId: run.runId,
      gitMode: 'rebase_onto_peer',
    }),
    dependency('c-failed', { state: 'upstream_failed' }),
  ];
  for (const row of [...deps].reverse()) store.putCrossCrewDependency(row);
  store.putCrossCrewDependency(dependency('cancelled', { state: 'cancelled' }));
  const pactQuery = vi.spyOn(store, 'listCrossCrewPacts');
  // Simulate overlapping reader results to ensure the merge deduplicates by depId.
  const depQuery = vi
    .spyOn(store, 'listCrossCrewDependencies')
    .mockReturnValue([...deps, deps[0]!, dependency('cancelled', { state: 'cancelled' })]);
  expect(read()).toEqual({
    pacts: pacts.map(({ pactId, kind, state, round, expiresAt }) => ({
      pactId,
      kind,
      state,
      round,
      peerRunId: 'peer-run',
      expiresAt,
    })),
    dependencies: deps.map(({ depId, gitMode, state }, index) => ({
      depId,
      direction: index === 1 ? 'downstream' : 'upstream',
      peerRunId: 'peer-run',
      gitMode,
      state,
    })),
    dependencyGroups: [deps[1]!, deps[2]!, deps[0]!].map(({ dependentRunId, gitMode, state }) => ({
      peerRunId: 'peer-run',
      direction: dependentRunId === run.runId ? 'upstream' : 'downstream',
      gitMode,
      state,
      dependentTaskCount: 0,
      runWideDependencyCount: 1,
    })),
    conflictWarnings: [],
  });
  expect(pactQuery).toHaveBeenCalledTimes(1);
  expect(pactQuery).toHaveBeenCalledWith(tenant, 'scope', { runId: run.runId });
  expect(depQuery).toHaveBeenCalledTimes(2);
  expect(depQuery).toHaveBeenCalledWith(tenant, 'scope', { dependentRunId: run.runId });
  expect(depQuery).toHaveBeenCalledWith(tenant, 'scope', { upstreamRunId: run.runId });
});

it('cross-crew revalidates tenant, scope, participation and peer membership on every ledger row', () => {
  const { store, run, seed, pact, dependency, read } = crossCrewFixture();
  seed('another-peer');
  seed('foreign-scope-peer', 'other-scope');
  seed('foreign-tenant-peer', 'scope', 'shared:other');
  const peers = ['missing-peer', 'foreign-scope-peer', 'foreign-tenant-peer', run.runId];
  vi.spyOn(store, 'listCrossCrewPacts').mockReturnValue([
    pact('visible'),
    pact('wrong-tenant', { tenantId: 'shared:other' }),
    pact('wrong-scope', { scopeId: 'other-scope' }),
    pact('unrelated', { proposerRunId: 'peer-run', targetRunId: 'another-peer' }),
    ...peers.map((targetRunId, index) => pact(`bad-peer-${index}`, { targetRunId })),
  ]);
  vi.spyOn(store, 'listCrossCrewDependencies').mockReturnValue([
    dependency('visible', { tenantId: 'shared:other', dependentTaskId: 'foreign-task' }),
    dependency('visible', { scopeId: 'other-scope', dependentTaskId: 'foreign-task' }),
    dependency('visible'),
    dependency('wrong-tenant', { tenantId: 'shared:other' }),
    dependency('wrong-scope', { scopeId: 'other-scope' }),
    dependency('unrelated', { dependentRunId: 'peer-run', upstreamRunId: 'another-peer' }),
    ...peers.map((upstreamRunId, index) => dependency(`bad-peer-${index}`, { upstreamRunId })),
  ]);
  const summary = read()!;
  expect(summary.pacts.map(({ pactId }) => pactId)).toEqual(['visible']);
  expect(summary.dependencies.map(({ depId }) => depId)).toEqual(['visible']);
  expect(summary.dependencyGroups).toEqual([
    {
      peerRunId: 'peer-run',
      direction: 'upstream',
      gitMode: 'wait_only',
      state: 'waiting',
      dependentTaskCount: 0,
      runWideDependencyCount: 1,
    },
  ]);
  const realGetSharedRun = store.getSharedRun.bind(store);
  const sharedLookup = vi
    .spyOn(store, 'getSharedRun')
    .mockImplementation((tenantId, runId) =>
      runId === 'peer-run'
        ? { ...realGetSharedRun(tenantId, runId)!, runId: 'different-run' }
        : realGetSharedRun(tenantId, runId),
    );
  expect(read()).toBeUndefined();
  sharedLookup.mockRestore();
  expect(read({ ...run, scopeId: 'other-scope' })).toBeUndefined();
  const realGetCrewRun = store.getCrewRun.bind(store);
  const nativeLookup = vi.spyOn(store, 'getCrewRun');
  for (const id of [run.runId, 'peer-run']) {
    for (const override of [{ id: 'different-run' }, { tenantId: 'shared:other' }]) {
      nativeLookup.mockImplementation((tenantId, runId) => {
        const native = realGetCrewRun(tenantId, runId);
        return native && runId === id ? { ...native, ...override } : native;
      });
      expect(read()).toBeUndefined();
    }
  }
});

it('cross-crew keeps validated warnings when private paths are withheld and ignores malformed metadata', () => {
  const { run, seed, now, read } = crossCrewFixture();
  seed('foreign-scope-peer', 'other-scope');
  // Exercise persisted malformed data at the reader boundary despite the typed producer.
  const withWarnings = (crossCrewConflictWarnings: unknown): SharedRunRecord =>
    ({ ...run, crossCrewConflictWarnings }) as SharedRunRecord;
  const valid = {
    peerRunId: 'peer-run',
    paths: [
      'src/z.ts',
      'src/a.ts',
      'src/a.ts',
      '../outside',
      '/home/private/file',
      'C:\\private\\file',
      'src/../private',
      'src/API_TOKEN=hidden-value.ts',
      'src/trailing-newline.ts\n',
      'src/trailing-tab.ts\t',
      'src/control-\u0000.ts',
      '.env',
      'config/.env.production',
      '.ssh/id_rsa',
      '.aws/credentials',
      'src/ghp_privateCredentialValue.ts',
      'src/eyJhbGciOiJub25lIn0.eyJzdWIiOiJmaXh0dXJlIn0.c2lnbmF0dXJl',
    ],
    reportedAt: now,
    note: 'PRIVATE_WARNING_PROSE',
    token: 'PRIVATE_WARNING_TOKEN',
  };
  expect(
    read(
      withWarnings([
        valid,
        { ...valid, peerRunId: 'foreign-scope-peer' },
        { ...valid, peerRunId: 'missing-peer' },
        { ...valid, peerRunId: run.runId },
        { ...valid, reportedAt: '2026-02-30T00:00:00.000Z' },
        { ...valid, reportedAt: 'Bearer hidden-value' },
        { ...valid, paths: 'src/private.ts' },
        { ...valid, paths: ['/home/private/only'] },
        { ...valid, paths: ['src/' + 'x'.repeat(241)] },
        null,
      ]),
    ),
  ).toEqual({
    pacts: [],
    dependencies: [],
    dependencyGroups: [],
    conflictWarnings: [
      { peerRunId: 'peer-run', paths: ['src/a.ts', 'src/z.ts'], reportedAt: now },
      { peerRunId: 'peer-run', paths: [], reportedAt: now },
    ],
  });
  for (const malformed of [
    undefined,
    null,
    {},
    'PRIVATE_WARNING_PROSE',
    [null, 1, 'text'],
    [{ peerRunId: 'peer-run' }],
  ])
    expect(read(withWarnings(malformed))).toBeUndefined();
});

it('cross-crew bounds and deterministically orders allowlisted output and rejects malformed scalar fields', () => {
  const { store, run, nowMs, pact, dependency, read } = crossCrewFixture();
  const pacts = Array.from({ length: 60 }, (_, i) => pact(`pact-${String(i).padStart(3, '0')}`));
  const dependencies = Array.from({ length: 60 }, (_, i) =>
    dependency(`dep-${String(i).padStart(3, '0')}`),
  );
  const warnings = Array.from({ length: 60 }, (_, i) => ({
    peerRunId: 'peer-run',
    paths: [
      ...Array.from(
        { length: 30 },
        (_, j) => `src/file-${String(j).padStart(3, '0')}.ts`,
      ).reverse(),
      'src/' + 'x'.repeat(241),
      '../private',
      '/private',
    ],
    reportedAt: new Date(nowMs - i * 1000).toISOString(),
    explanation: 'PRIVATE_WARNING_PROSE',
  }));
  const invalidPacts = [
    pact('x'.repeat(129)),
    pact('Bearer hidden-value'),
    pact('ghp_privateCredentialValue'),
    ...['trailing-newline\n', 'trailing-tab\t', 'control-\u0000'].map((id) => pact(id)),
    pact('bad-round', { round: 3 as 1 }),
    pact('bad-date', { expiresAt: '2026-02-30T00:00:00.000Z' }),
    pact('bad-updated-date', { state: 'rejected', updatedAt: 'yesterday' }),
    { ...pact('bad-kind'), kind: 'PRIVATE_KIND' } as unknown as CrossCrewPact,
    { ...pact('bad-state'), state: 'PRIVATE_STATE' } as unknown as CrossCrewPact,
  ];
  const invalidDependencies = [
    dependency('x'.repeat(129)),
    dependency('Bearer hidden-value'),
    dependency('ghp_privateCredentialValue'),
    ...['trailing-newline\n', 'trailing-tab\t', 'control-\u0000'].map((id) => dependency(id)),
    dependency('bad-created-date', { createdAt: '2026-02-30T00:00:00.000Z' }),
    dependency('bad-updated-date', { updatedAt: 'yesterday' }),
    { ...dependency('bad-mode'), gitMode: 'PRIVATE_GIT_MODE' } as unknown as CrossCrewDependency,
    { ...dependency('bad-state'), state: 'PRIVATE_STATE' } as unknown as CrossCrewDependency,
  ];
  const pactQuery = vi.spyOn(store, 'listCrossCrewPacts').mockReturnValue(invalidPacts);
  const depQuery = vi
    .spyOn(store, 'listCrossCrewDependencies')
    .mockReturnValue(invalidDependencies);
  expect(read()).toBeUndefined();
  pactQuery.mockReturnValue([...invalidPacts, ...pacts].reverse());
  depQuery.mockReturnValue([...invalidDependencies, ...dependencies].reverse());
  const metadata = { ...run, crossCrewConflictWarnings: warnings };
  const result = read(metadata)!;
  expect(result.pacts).toHaveLength(50);
  expect(result.dependencies).toHaveLength(50);
  expect(result.dependencyGroups).toEqual([
    {
      peerRunId: 'peer-run',
      direction: 'upstream',
      gitMode: 'wait_only',
      state: 'waiting',
      dependentTaskCount: 0,
      runWideDependencyCount: 60,
    },
  ]);
  expect(result.conflictWarnings).toHaveLength(50);
  expect(result.pacts.map(({ pactId }) => pactId)).toEqual(
    pacts.slice(0, 50).map(({ pactId }) => pactId),
  );
  expect(result.dependencies.map(({ depId }) => depId)).toEqual(
    dependencies.slice(0, 50).map(({ depId }) => depId),
  );
  expect(
    result.conflictWarnings.every(
      ({ paths }) => paths.length === 20 && paths.every((path) => path.length <= 240),
    ),
  ).toBe(true);
  const encoded = JSON.stringify(result);
  for (const privateValue of [
    'PRIVATE_',
    'hidden-value',
    'ghp_',
    '../private',
    '/private',
    'terms',
    'decidedBy',
    'satisfiedBranch',
    'satisfiedSha',
  ])
    expect(encoded).not.toContain(privateValue);
  pactQuery.mockReturnValue([...pacts, ...invalidPacts]);
  depQuery.mockReturnValue([...dependencies, ...invalidDependencies]);
  const reversedWarnings = { ...run, crossCrewConflictWarnings: [...warnings].reverse() };
  expect(read(reversedWarnings)).toEqual(result);
});

it('cross-crew omits empty summaries and preserves local board and snapshot responses', async () => {
  const { read, store } = crossCrewFixture();
  expect(read()).toBeUndefined();
  const { run } = await start();
  const pactQuery = vi.spyOn(store, 'listCrossCrewPacts');
  const depQuery = vi.spyOn(store, 'listCrossCrewDependencies');
  expect(h.services.missionControl.getBoard('default', run.id)).not.toHaveProperty('crossCrew');
  const snapshot = h.services.missionControl.getNow('default');
  for (const board of Object.values(snapshot.buckets).flat())
    expect(board).not.toHaveProperty('crossCrew');
  expect(pactQuery).not.toHaveBeenCalled();
  expect(depQuery).not.toHaveBeenCalled();
});

it('cross-crew preserves generated ledger IDs and normalizes offset timestamps', () => {
  const { store, run, pact, dependency, read } = crossCrewFixture();
  const pactId = `cross-crew:pact:${'a'.repeat(64)}`;
  const depId = `cross-crew:dependency:${'b'.repeat(64)}`;
  const offsetTime = '2026-01-01T01:00:00.123+01:00';
  store.putCrossCrewPact(pact(pactId, { expiresAt: offsetTime }));
  store.putCrossCrewDependency(dependency(depId));
  const metadata = {
    ...run,
    crossCrewConflictWarnings: [
      { peerRunId: 'peer-run', paths: ['src/a.ts'], reportedAt: offsetTime },
    ],
  };
  expect(read(metadata)).toEqual({
    pacts: [
      {
        pactId,
        kind: 'sequence',
        state: 'proposed',
        round: 1,
        peerRunId: 'peer-run',
        expiresAt: '2026-01-01T00:00:00.123Z',
      },
    ],
    dependencies: [
      {
        depId,
        direction: 'upstream',
        peerRunId: 'peer-run',
        gitMode: 'wait_only',
        state: 'waiting',
      },
    ],
    dependencyGroups: [
      {
        peerRunId: 'peer-run',
        direction: 'upstream',
        gitMode: 'wait_only',
        state: 'waiting',
        dependentTaskCount: 0,
        runWideDependencyCount: 1,
      },
    ],
    conflictWarnings: [
      { peerRunId: 'peer-run', paths: ['src/a.ts'], reportedAt: '2026-01-01T00:00:00.123Z' },
    ],
  });
});
