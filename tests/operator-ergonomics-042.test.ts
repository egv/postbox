import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrewRunConfig } from '../src/domain/types';
import { coordinationTools } from '../src/mcp/tools/coordination';
import { crewTools } from '../src/mcp/tools/crew';
import { makeHarness, type TestHarness } from './helpers';

const caller = (actorId: string) => ({ tenantId: 'default', actorId });
const operator = caller('operator');
let h: TestHarness;

beforeEach(async () => {
  h = await makeHarness();
});
afterEach(async () => {
  await h.app.close();
});

const start = (config?: Partial<CrewRunConfig>) =>
  h.services.crew.start(operator, {
    brief: 'Operator ergonomics',
    workingContext: { repoPath: '/tmp/project' },
    config,
  });
const member = (runId: string, role: string) =>
  h.services.store.listCrewMembers(runId).find((entry) => entry.role === role)!;
const status = (runId: string) => h.services.crew.getRunDetail(operator, runId);

async function planned(taskIds: string[] = ['implementation'], config?: Partial<CrewRunConfig>) {
  const run = await start(config);
  await h.services.crew.submitPlan(
    caller(member(run.id, 'planner').id),
    run.id,
    taskIds.map((id) => ({ id, description: `Implement ${id}` })),
  );
  return run.id;
}

async function refuse(runId: string) {
  const worker = caller(member(runId, 'worker').id);
  const task = h.services.crew.claimTask(worker, runId)!;
  await h.services.crew.reportOutcome(worker, runId, task.id, 'failed', undefined, 'Out of scope');
  return { task, worker };
}

describe('operator retry and planner role validation', () => {
  it.each(['http opt-out', 'mcp opt-out', 'manual pause'])('keeps a %s paused', async (variant) => {
    const runId = await planned();
    const { task } = await refuse(runId);
    if (variant === 'manual pause') h.services.crew.pause(operator, runId);
    const body = {
      guidance: 'Retry this task',
      ...(variant === 'manual pause' ? {} : { autoResume: false }),
    };
    if (variant === 'mcp opt-out') {
      const tool = crewTools.find((entry) => entry.name === 'postbox_crew_retry_task')!;
      await tool.handler(h.services, operator, { crewRunId: runId, taskId: task.id, ...body });
    } else {
      const response = await h.app.inject({
        method: 'POST',
        url: `/v1/crew/runs/${runId}/tasks/${task.id}/retry`,
        headers: { 'x-postbox-actor': operator.actorId },
        payload: body,
      });
      expect(response.statusCode).toBe(200);
    }
    expect(status(runId).run.state).toBe('paused');
    expect(status(runId).tasks[0]?.state).toBe('ready');
  });

  it('resumes when the last of several parked tasks is retried', async () => {
    const runId = await planned(['first', 'second']);
    const first = await refuse(runId);
    const second = await refuse(runId);
    expect(status(runId).run.state).toBe('paused');
    await h.services.crew.retryTask(operator, runId, first.task.id, 'Resolve first');
    expect(status(runId).run.state).toBe('paused');
    await h.services.crew.retryTask(operator, runId, second.task.id, 'Resolve second');
    expect(status(runId).run.state).toBe('executing');
  });

  it.each(['reviewer', 'planner', 'typo-worker'])(
    'rejects the role %s without accepting the plan',
    async (role) => {
      const run = await start();
      const before = status(run.id);
      const response = await h.app.inject({
        method: 'PUT',
        url: `/v1/crew/runs/${run.id}/plan`,
        headers: { 'x-postbox-actor': member(run.id, 'planner').id },
        payload: { tasks: [{ id: 'specialized', description: 'Implement it', role }] },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        code: 'INVALID_PLAN',
        message: expect.stringMatching(`UNKNOWN_TASK_ROLE.*specialized.*${role}.*worker`),
      });
      expect(status(run.id)).toEqual(before);
    },
  );
});

describe('scoped operator approval', () => {
  it('fences the exact worker refusal and revision and commits the approval atomically', async () => {
    const runId = await planned();
    const { task, worker } = await refuse(runId);
    const failureEventId = h.services.store.getTaskFailureProof('default', task.id)!;
    // Activity IDs may sort across an engine restart differently from the writes they describe.
    const listActivity = h.services.store.listCrewActivity.bind(h.services.store);
    vi.spyOn(h.services.store, 'listCrewActivity').mockImplementation((id) => {
      const events = listActivity(id);
      return [
        ...events.filter((event) => event.id === failureEventId),
        ...events.filter((event) => event.id !== failureEventId),
      ];
    });
    const before = status(runId);
    const command = {
      runId,
      taskId: task.id,
      expectedRevision: before.revision,
      failureEventId,
      approvedScope: 'Proceed using the existing design',
    };
    const detail = await h.app.inject({
      method: 'GET',
      url: `/v1/crew/runs/${runId}`,
      headers: { 'x-postbox-actor': operator.actorId },
    });
    expect(detail.json().tasks).toMatchObject([{ workerFailureProof: failureEventId }]);
    await expect(h.services.crew.continueUiApproval(worker, command)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    for (const variant of [
      { ...command, expectedRevision: before.revision - 1 },
      { ...command, failureEventId: 'different-failure' },
    ]) {
      await expect(h.services.crew.continueUiApproval(operator, variant)).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect(status(runId)).toEqual(before);
    }
    const fault = vi.spyOn(h.services.store, 'insertCrewActivity').mockImplementation(() => {
      throw new Error('cannot save approval audit');
    });
    await expect(h.services.crew.continueUiApproval(operator, command)).rejects.toThrow(
      'cannot save approval audit',
    );
    fault.mockRestore();
    expect(status(runId)).toEqual(before);
    await h.services.crew.continueUiApproval(operator, command);
    expect(status(runId).run.state).toBe('executing');
    expect(h.services.crew.listActivity(operator, runId)).toContainEqual(
      expect.objectContaining({ kind: 'task_reopened', detail: command.approvedScope }),
    );
    const replacement = h.services.store
      .listCrewMembers(runId)
      .findLast((entry) => entry.role === 'worker')!;
    expect(h.services.crew.claimTask(caller(replacement.id), runId)?.description).toContain(
      command.approvedScope,
    );
    await expect(h.services.crew.continueUiApproval(operator, command)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('reopens the exact exhausted review and increments its parked attempt', async () => {
    const runId = await planned(['implementation'], { mode: 'single_wave', reviewIterationCap: 1 });
    const worker = caller(member(runId, 'worker').id);
    const reviewer = caller(member(runId, 'reviewer').id);
    const task = h.services.crew.claimTask(worker, runId)!;
    await h.services.crew.reportOutcome(worker, runId, task.id, 'completed');
    const parked = await h.services.crew.submitReview(
      reviewer,
      runId,
      task.id,
      'NEEDS_WORK',
      'Fix the regression',
    );
    const before = status(runId);
    expect(before.reviewRecoveries[0]).toMatchObject({
      status: 'needs_operator',
      attempt: parked.attempt,
    });
    const command = {
      runId,
      taskId: task.id,
      expectedRevision: before.revision,
      parkedAttempt: parked.attempt,
      approvedScope: 'Limit the revision to the failing path',
    };
    await expect(
      h.services.crew.continueUiApproval(operator, { ...command, parkedAttempt: task.attempt }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(status(runId)).toEqual(before);
    await h.services.crew.continueUiApproval(operator, command);
    expect(status(runId).run.state).toBe('executing');
    expect(status(runId).tasks[0]).toMatchObject({ state: 'ready', attempt: parked.attempt + 1 });
  });
});

describe('structured heartbeat progress', () => {
  it('keeps legacy progress silent through repeated activity and liveness-only renewals', async () => {
    const runId = await planned();
    const worker = caller(member(runId, 'worker').id);
    h.services.crew.claimTask(worker, runId);
    const { presence } = h.services;
    const progressAt = h.clock.now().toISOString();
    const pulse = () => presence.getPulse('default', worker.actorId, h.clock.now().getTime());
    presence.heartbeat(worker, 'Reading');
    h.clock.advanceMs(299_999);
    presence.heartbeat(worker);
    expect(pulse()).toMatchObject({
      summary: 'Reading',
      lastProgressAt: progressAt,
      silentSeconds: 299,
      isSilent: false,
    });
    h.clock.advanceMs(1);
    presence.heartbeat(worker, '');
    presence.heartbeat(worker, 'Reading');
    expect(pulse()).toMatchObject({
      summary: 'Reading',
      lastProgressAt: progressAt,
      silentSeconds: 300,
      isSilent: true,
    });
  });

  it('reports changed legacy activity as fresh progress after a structured heartbeat', async () => {
    const runId = await planned();
    const worker = caller(member(runId, 'worker').id);
    h.services.crew.claimTask(worker, runId);
    const { presence } = h.services;
    presence.heartbeat(worker, 'Editing', { phase: 'editing', summary: 'Editing' });
    h.clock.advanceMs(360_000);
    presence.heartbeat(worker, 'Running tests');
    expect(presence.getPulse('default', worker.actorId, h.clock.now().getTime())).toMatchObject({
      phase: 'idle',
      summary: 'Running tests',
      lastProgressAt: h.clock.now().toISOString(),
      silentSeconds: 0,
      isSilent: false,
    });
  });

  it('updates member liveness but marks unchanged progress silent at exactly five minutes', async () => {
    const runId = await planned();
    const worker = caller(member(runId, 'worker').id);
    h.services.crew.claimTask(worker, runId);
    const send = (payload: Record<string, string>) =>
      h.app.inject({
        method: 'POST',
        url: '/v1/presence/heartbeat',
        headers: { 'x-postbox-actor': worker.actorId },
        payload,
      });
    const progress = {
      phase: 'editing',
      summary: 'Editing the implementation',
      lastProgressAt: h.clock.now().toISOString(),
    };
    expect((await send({ ...progress, currentActivity: 'working' })).statusCode).toBe(200);
    h.clock.advanceMs(299_999);
    const pulse = () =>
      h.services.presence.getPulse('default', worker.actorId, h.clock.now().getTime());
    expect(pulse()).toMatchObject({ ...progress, silentSeconds: 299, isSilent: false });
    h.clock.advanceMs(1);
    expect((await send({})).statusCode).toBe(200);
    expect(pulse()).toMatchObject({ ...progress, silentSeconds: 300, isSilent: true });
    expect(h.services.store.getCrewMember('default', worker.actorId)?.lastHeartbeatAt).toBe(
      h.clock.now().toISOString(),
    );
    expect(
      h.services.presence.getPulse('other', worker.actorId, h.clock.now().getTime()),
    ).toMatchObject({ summary: null, lastProgressAt: null, isSilent: false });
    expect((await send({ summary: 'x'.repeat(121) })).statusCode).toBe(400);
    expect((await send({ phase: 'other' })).statusCode).toBe(400);
    expect((await send({ lastProgressAt: 'invalid' })).statusCode).toBe(400);
    const tool = coordinationTools.find((entry) => entry.name === 'postbox_heartbeat')!;
    await tool.handler(h.services, worker, { phase: 'testing', summary: 'Running targeted tests' });
    expect(pulse()).toMatchObject({
      phase: 'testing',
      summary: 'Running targeted tests',
      silentSeconds: 0,
      isSilent: false,
    });
  });
});
