import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  CrewBoardResponse,
  MissionControlResponse,
} from '../../src/contracts/mission-control';
import { FakeThreadResolver } from '../../src/services/thread-resolver';
import { makeHarness } from '../../tests/helpers';
import plugin, { type EngineResult } from '../server';
import { startFakeCommittedService } from './committed-service';

const boot = vi.hoisted(() => vi.fn());
vi.mock('../vendor/engine.mjs', () => ({ startEmbeddedEngine: boot }));
vi.mock('../components/ui/icon', () => ({ Icon: () => null }));

const cleanups: Array<() => void | Promise<void>> = [];
const operator = { tenantId: 'default', actorId: 'operator' };
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

async function fixture(maxWorkers = 16) {
  const repoPath = mkdtempSync(join(tmpdir(), 'postbox-panel-mission-'));
  cleanups.push(() => rmSync(repoPath, { recursive: true, force: true }));
  const engine = await makeHarness({ maxWorkers });
  cleanups.push(() => engine.app.close());
  const baseUrl = await engine.app.listen({ host: '127.0.0.1', port: 0 });
  const bbProject = 'project-wave1';
  const source = {
    id: 'source',
    hostId: 'local-host',
    projectId: bbProject,
    path: repoPath,
    type: 'local_path' as const,
    isDefault: true,
    createdAt: 0,
    updatedAt: 0,
  };
  const host = createFakePluginHost({
    pluginId: 'postbox',
    dataDir: join(repoPath, 'host'),
    settings: { organizeCrewThreads: false, hideCrewThreads: false },
    sdk: {
      system: { config: async () => ({ primaryHostId: 'local-host', dataDir: repoPath }) },
      projects: {
        get: async () => ({
          id: bbProject,
          kind: 'standard',
          name: 'Wave 1',
          gitRemoteUrl: null,
          sources: [source],
          createdAt: 0,
          updatedAt: 0,
        }),
      },
    },
  });
  cleanups.push(() => host.harness.lifecycle.dispose());
  boot.mockResolvedValue({
    baseUrl,
    dispose: async () => {},
    activate: () => {},
    getGlobalMemberLimit: () => maxWorkers,
    setGlobalMemberLimit: async () => {},
    onActivity: () => () => {},
    continueUiApproval: engine.services.crew.continueUiApproval.bind(engine.services.crew),
  });
  await plugin(host.bb);
  await startFakeCommittedService(host);
  const rpc = host.harness.behavior.callRpc.bind(host.harness.behavior);
  return { engine, rpc, host, repoPath, bbProject };
}

it('previews the active project and launches its crew directly through the panel RPC', async () => {
  const { engine, rpc, repoPath, bbProject } = await fixture();
  mkdirSync(join(repoPath, 'specs/043-mission'), { recursive: true });
  writeFileSync(join(repoPath, 'specs/043-mission/spec.md'), '# Mission Control');
  const project = { repoPath, bbProject };
  expect(await rpc('getLaunchProject', { bbProject })).toMatchObject({
    ok: true,
    data: { ...project, name: 'Wave 1' },
  });
  expect(
    await rpc('listProjectSpecs', { ...project, repoPath: join(repoPath, 'host') }),
  ).toMatchObject({ ok: false, error: { status: 403 } });
  expect(await rpc('listProjectSpecs', project)).toMatchObject({
    ok: true,
    data: { specs: [{ key: '043-mission' }] },
  });
  const result = (await rpc('startCrewFromUi', {
    ...project,
    brief: 'Implement specs/043-mission/spec.md',
    workerConcurrency: 2,
    isolation: 'shared',
  })) as EngineResult<{ id: string }>;
  expect(result).toMatchObject({ ok: true, data: { state: 'planning' } });
  expect(engine.spawner.requests).toHaveLength(1);
  if (!result.ok) throw new Error('Start did not return a run');
  const run = engine.services.store.getCrewRun('default', result.data.id)!;
  engine.services.store.updateCrewRun({ ...run, territory: ['specs/043-mission/spec.md'] });
  expect(await rpc('listProjectSpecs', project)).toMatchObject({
    ok: true,
    data: {
      territoryOverlaps: [
        { runId: result.data.id, paths: expect.arrayContaining(['specs/043-mission/spec.md']) },
      ],
    },
  });
  expect(await rpc('getRunBoard', { runId: result.data.id })).toMatchObject({
    ok: true,
    data: { runId: result.data.id, stage: 'clarifying' },
  });
  expect(await rpc('getCrewStats', {})).toMatchObject({ ok: true, data: { totalRuns: 1 } });
});

it('adds the advertised Mission Control deep link to a successful native launch receipt', async () => {
  const { engine, host, repoPath, bbProject } = await fixture();
  const threadId = 'origin-thread';
  engine.services.threadResolver = new FakeThreadResolver({ [threadId]: repoPath }, [], false, {
    [threadId]: bbProject,
  });
  vi.stubEnv(
    'POSTBOX_MISSION_CONTROL_URL',
    'https://observer.example/mission-control?unexpected=token',
  );
  const result = await host.harness.behavior.callAgentTool(
    'postbox_start_crew',
    {
      brief: 'Launch a crew from chat',
      supervision: 'off',
    },
    { threadId, projectId: bbProject },
  );
  const run = engine.services.store.listCrewRuns('default')[0]!;
  expect(result).toContain(
    `[Mission Control](<https://observer.example/mission-control?run=${run.id}>)`,
  );
  expect(result).not.toContain('unexpected=');
  expect(engine.spawner.requests).toHaveLength(1);
});

it('renders parked runs, live heartbeat silence, and a structured milestone and rejects stale approval', async () => {
  const { engine, rpc, host, repoPath, bbProject } = await fixture();
  const { crew, store } = engine.services;
  const run = await crew.start(operator, {
    brief: 'Observability checker',
    workingContext: { repoPath, bbProject },
  });
  const members = () => store.listCrewMembers(run.id);
  await crew.submitPlan(
    { ...operator, actorId: members().find(({ role }) => role === 'planner')!.id },
    run.id,
    [{ id: 'a', description: 'Implement' }],
  );
  const worker = members().find(({ role }) => role === 'worker')!;
  const member = { ...operator, actorId: worker.id };
  const task = crew.claimTask(member, run.id)!;
  expect(
    await host.harness.behavior.callAgentTool(
      'crew_heartbeat',
      {
        phase: 'testing',
        summary: 'Running contract suite',
        lastProgressAt: engine.clock.now().toISOString(),
      },
      { threadId: worker.bbThreadId! },
    ),
  ).toBe('ok');
  engine.clock.advanceMs(360_000);
  const snapshot = (await rpc('getMissionControlNow', {})) as EngineResult<MissionControlResponse>;
  if (!snapshot.ok) throw new Error('Mission Control returned no data');
  // @ts-expect-error The plugin project configures JSX.
  const { CrewRunSections } = await import('../app');
  const nowHtml = renderToStaticMarkup(
    createElement(CrewRunSections, { runs: [], snapshot: snapshot.data, onOpen: vi.fn() }),
  );
  expect(nowHtml).toContain('Running contract suite');
  expect(nowHtml).toContain('Silent 6m');
  await crew.reportOutcome(
    member,
    run.id,
    task.id,
    'failed',
    undefined,
    'Needs implementation approval',
  );
  const parked = (await rpc('getMissionControlNow', {})) as EngineResult<MissionControlResponse>;
  if (!parked.ok) throw new Error('Parked run projection unavailable');
  const parkedHtml = renderToStaticMarkup(
    createElement(CrewRunSections, { runs: [], snapshot: parked.data, onOpen: vi.fn() }),
  );
  expect(parkedHtml).toContain('Needs Attention');
  expect(parkedHtml).toContain('Needs Triage');
  expect(parkedHtml).toContain('Observability checker');
  // @ts-expect-error The plugin project configures JSX.
  const { MilestoneTimeline } = await import('../milestone-timeline');
  expect(
    renderToStaticMarkup(
      createElement(MilestoneTimeline, { events: crew.listActivity(operator, run.id) }),
    ),
  ).toContain('Plan accepted');

  const before = crew.getRunDetail(operator, run.id);
  const failureEventId = before.tasks[0]!.workerFailureProof!;
  const approval = {
    runId: run.id,
    taskId: task.id,
    failureEventId,
    expectedRevision: before.revision,
    approvedScope: 'Keep the original design',
    key: 'approve-one',
  };
  expect(
    await rpc('resolveWorkerDecisionFromUi', {
      ...approval,
      expectedRevision: before.revision - 1,
    }),
  ).toMatchObject({ ok: false, error: { status: 409 } });
  expect(crew.getRunDetail(operator, run.id)).toEqual(before);
  expect(
    await rpc('resolveWorkerDecisionFromUi', approval, {
      experimental_caller: { kind: 'plugin', pluginId: 'other' },
    }),
  ).toMatchObject({ ok: false, error: { status: 403 } });
  expect(await rpc('resolveWorkerDecisionFromUi', approval)).toMatchObject({
    ok: true,
    data: { state: 'ready' },
  });
  expect(crew.getRunDetail(operator, run.id).run.state).toBe('executing');
});

it('renders the actual capacity wait and first attempt from the panel RPCs', async () => {
  const { engine, rpc, repoPath, bbProject } = await fixture(3);
  const { crew, store } = engine.services;
  const run = await crew.start(operator, {
    brief: 'At global capacity',
    workingContext: { repoPath, bbProject },
    config: { workerConcurrency: 1 },
  });
  const caller = (role: string) => ({
    ...operator,
    actorId: store.listCrewMembers(run.id).find((member) => member.role === role)!.id,
  });
  await crew.submitPlan(caller('planner'), run.id, [
    { id: 'a', description: 'First change' },
    { id: 'b', description: 'Other change' },
  ]);
  const claimed = crew.claimTask(caller('worker'), run.id)!;
  expect(claimed.attempt).toBe(0);

  const now = (await rpc('getMissionControlNow', {})) as EngineResult<MissionControlResponse>;
  const board = (await rpc('getRunBoard', { runId: run.id })) as EngineResult<CrewBoardResponse>;
  if (!now.ok || !board.ok) throw new Error('Mission Control projections unavailable');
  const detail = '3 of 3 global member slots in use';
  expect(board.data.tasks.map((task) => task.attempt)).toEqual([0, 0]);
  expect(board.data.tasks.find(({ taskId }) => taskId !== claimed.id)).toMatchObject({
    waitDiagnostic: { code: 'global_member_cap', detail },
  });
  // @ts-expect-error The plugin project configures JSX.
  const { CrewRunSections } = await import('../app');
  // @ts-expect-error The plugin project configures JSX.
  const { PipelineBoard } = await import('../mission-control-board');
  const sidebar = renderToStaticMarkup(
    createElement(CrewRunSections, { runs: [], snapshot: now.data, onOpen: vi.fn() }),
  );
  const pipeline = renderToStaticMarkup(createElement(PipelineBoard, { board: board.data }));
  expect(sidebar).toContain(detail);
  expect(pipeline).toContain(detail);
  const activeSlots = sidebar.match(/<ul aria-label="Active slots"[^>]*>(.*?)<\/ul>/s)?.[1];
  expect(activeSlots).toContain('Attempt 1/3');
  expect(pipeline.match(/Attempt 1\/3/g)).toHaveLength(2);
  expect(pipeline).not.toContain('Attempt 0/3');
  expect(pipeline).toContain('Wave 1 of 1 (calibrating)');
});

it('renders the backend ETA when remaining stages are calibrated and earlier stages are sparse', async () => {
  const { engine, rpc, repoPath, bbProject } = await fixture();
  const { crew, store } = engine.services;
  const run = await crew.start(operator, {
    brief: 'Review a fourth wave',
    workingContext: { repoPath, bbProject },
    config: { mode: 'autonomous', workerConcurrency: 1 },
  });
  const caller = (role: string) => ({
    ...operator,
    actorId: store.listCrewMembers(run.id).find((member) => member.role === role)!.id,
  });
  await crew.submitPlan(caller('planner'), run.id, [
    { id: 'a', description: 'First change' },
    { id: 'b', description: 'Second change', dependsOn: ['a'] },
    { id: 'c', description: 'Third change', dependsOn: ['b'] },
    { id: 'd', description: 'Fourth change', dependsOn: ['c'] },
  ]);
  for (const key of ['a', 'b', 'c', 'd']) {
    const worker = caller('worker');
    const task = crew.claimTask(worker, run.id)!;
    expect(task.id).toBe(`${run.id}:${key}`);
    engine.clock.advanceMs(60_000);
    await crew.reportOutcome(worker, run.id, task.id, 'completed');
    if (key !== 'd') {
      engine.clock.advanceMs(45_000);
      await crew.submitReview(caller('reviewer'), run.id, task.id, 'SHIP', 'Checked');
    }
  }
  const result = (await rpc('getRunBoard', { runId: run.id })) as EngineResult<CrewBoardResponse>;
  if (!result.ok) throw new Error('Run board unavailable');
  const { horizon, stage } = result.data;
  expect(stage).toBe('in_review');
  expect(horizon).toMatchObject({ calibrating: false, estimatedRemainingSeconds: 45 });
  expect(horizon.stageTelemetry).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ stage: 'clarifying', sampleCount: 1 }),
      expect.objectContaining({ stage: 'queued', sampleCount: 1 }),
      expect.objectContaining({ stage: 'in_review', sampleCount: 3, medianSeconds: 45 }),
    ]),
  );
  // @ts-expect-error The plugin project configures JSX.
  const { PipelineBoard } = await import('../mission-control-board');
  const pipeline = renderToStaticMarkup(createElement(PipelineBoard, { board: result.data }));
  expect(pipeline).toContain('Wave 4 of 4 · 45s remaining');
  expect(pipeline).not.toContain('(calibrating)');
});

it('requires the exact exhausted review attempt and forwards retry auto-resume opt-out', async () => {
  const { engine, rpc, repoPath, bbProject } = await fixture();
  const { crew, store } = engine.services;
  const run = await crew.start(operator, {
    brief: 'Review recovery',
    workingContext: { repoPath, bbProject },
    config: { mode: 'single_wave', reviewIterationCap: 1 },
  });
  const caller = (role: string) => ({
    ...operator,
    actorId: store.listCrewMembers(run.id).find((member) => member.role === role)!.id,
  });
  await crew.submitPlan(caller('planner'), run.id, [
    { id: 'review', description: 'Review this change' },
  ]);
  const task = crew.claimTask(caller('worker'), run.id)!;
  await crew.reportOutcome(caller('worker'), run.id, task.id, 'completed');
  const parked = await crew.submitReview(
    caller('reviewer'),
    run.id,
    task.id,
    'NEEDS_WORK',
    'Correct the output',
  );
  const before = crew.getRunDetail(operator, run.id);
  expect(before.reviewRecoveries[0]).toMatchObject({ status: 'needs_operator' });
  const input = {
    runId: run.id,
    taskId: task.id,
    expectedRevision: before.revision,
    approvedScope: 'Correct the output',
    key: 'review-confirmation',
  };
  expect(await rpc('reopenReviewFromUi', { ...input, parkedAttempt: task.attempt })).toMatchObject({
    ok: false,
    error: { status: 409 },
  });
  expect(crew.getRunDetail(operator, run.id)).toEqual(before);
  expect(
    await rpc('reopenReviewFromUi', { ...input, parkedAttempt: parked.attempt }),
  ).toMatchObject({ ok: true, data: { attempt: parked.attempt + 1 } });

  const liveWorker = store
    .listCrewMembers(run.id)
    .findLast((member) => member.role === 'worker' && member.state !== 'finished')!;
  const worker = { ...operator, actorId: liveWorker.id };
  expect(crew.claimTask(worker, run.id)?.id).toBe(task.id);
  await crew.reportOutcome(worker, run.id, task.id, 'failed');
  const refusal = crew.getRunDetail(operator, run.id);
  expect(
    await rpc('retryTask', {
      runId: run.id,
      taskId: task.id,
      guidance: 'Stage the retry',
      autoResume: false,
      expectedRevision: refusal.revision,
      key: 'stage-retry',
    }),
  ).toMatchObject({ ok: true, data: { state: 'ready' } });
  expect(crew.getRunDetail(operator, run.id).run.state).toBe('paused');
});
