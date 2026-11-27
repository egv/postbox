import { afterEach, beforeEach, expect, it } from 'vitest';
import type { QuotaWindowState, TaskDecisionRecord } from '../src/domain/wave1-types';
import { makeHarness, type TestHarness } from './helpers';
import { envelope, grantInput, registerInput, tenant, tokens } from './helpers/shared-026';
import { githubHarness } from './helpers/shared-026.github';

let h: TestHarness;
const operator = { tenantId: 'default', actorId: 'operator' };

beforeEach(async () => {
  h = await makeHarness();
});
afterEach(async () => {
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
