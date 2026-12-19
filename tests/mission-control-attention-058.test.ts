import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Duty, Question } from '../src/domain/crew-input';
import { makeHarness, type TestHarness } from './helpers';

let h: TestHarness;
const tenantId = 'default';
const operator = { tenantId, actorId: 'operator' };
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(async () => {
  await h.app.close();
});

async function crew(ids: string[]) {
  const { crew, store, missionControl } = h.services;
  const run = await crew.start(operator, {
    brief: 'Attention cases',
    workingContext: { repoPath: '/tmp/work' },
  });
  const planner = store.listCrewMembers(run.id).find((m) => m.role === 'planner')!;
  if (ids.length)
    await crew.submitPlan(
      { ...operator, actorId: planner.id },
      run.id,
      ids.map((id) => ({ id, description: id })),
    );
  const runId = run.id;
  const worker = store.listCrewMembers(runId).find((m) => m.role === 'worker');
  const id = (name: string) => `${runId}:${name}`;
  function hold(
    name: string,
    category: Question['category'],
    attempts = 0,
    deferredUntil?: number,
  ) {
    const task = store.getTask(tenantId, id(name));
    const askerActorId = task ? worker!.id : planner.id;
    if (task) store.updateTask({ ...task, state: 'claimed', claimedBy: askerActorId });
    const now = h.clock.now().toISOString();
    const itemId = `private-item-${name}`;
    const ref: Duty = {
      kind: 'question',
      eventId: `private-event-${name}`,
      itemId,
      threadId: 'private-origin',
      alias: 'private-alias',
      attempts: 0,
      rearmed: false,
      nextDue: 0,
    };
    const question: Question = {
      kind: 'question',
      itemId,
      runId,
      version: 1,
      scope: task
        ? { phase: 'worker', taskId: task.id, attempt: task.attempt }
        : { phase: 'planning' },
      askerActorId,
      roleKey: task ? 'worker' : 'planner',
      category,
      question: 'private-body',
      references: ['private-ref'],
      state: 'waiting_owner',
      recipient: 'current',
      holdActive: true,
      createdAt: now,
      updatedAt: now,
      ...(deferredUntil && { deferredUntil: new Date(deferredUntil).toISOString() }),
    };
    store.saveInput({
      tenantId,
      runId,
      kind: 'question',
      key: itemId,
      value: {
        question,
        threadId: 'private-member',
        memberAlias: 'private-alias',
        duties: { question: ref },
      },
    });
    const save = (patch: Partial<Duty>) =>
      store.saveInput({
        tenantId,
        runId,
        kind: 'duty',
        key: ref.eventId,
        value: { ...ref, attempts, deferredUntil, ...patch },
      });
    save({});
    return save;
  }
  return { runId, id, hold, board: () => missionControl.getBoard(tenantId, runId) };
}

it('separates active decisions, deferred technical holds and exhausted reminders across buckets', async () => {
  const a = await crew(['156']);
  const b = await crew(['166', '169', 'owner']);
  const now = h.clock.now().getTime();
  const rearm = a.hold('156', 'technical', 5, now - 1);
  b.hold('166', 'technical', 2, now + 60000);
  b.hold('169', 'technical', 2, now + 90000);
  b.hold('owner', 'owner_decision');
  const snapshot = h.services.missionControl.getNow(tenantId);
  expect(snapshot.attentionCounts).toMatchObject({
    needsAuthor: 1,
    needsSupervisor: 0,
    overdue: 1,
    deferred: 1,
    needsTriage: 0,
  });
  expect(snapshot.buckets.active).toHaveLength(2);
  expect(a.board()).toMatchObject({
    ownerNeeded: false,
    counts: { overdueTasks: 1, needsAuthorTasks: 0 },
    tasks: [{ attention: [{ kind: 'overdue', reason: 'technical' }] }],
  });
  expect(b.board().counts).toMatchObject({ needsAuthorTasks: 1, deferredTasks: 2 });
  expect(b.board().attention).toEqual([
    { kind: 'needsAuthor', reason: 'owner_decision' },
    { kind: 'deferred', reason: 'technical', deferredUntil: new Date(now + 60000).toISOString() },
  ]);
  expect(b.board().tasks.find((t) => t.taskId === b.id('166'))).toMatchObject({
    ownerNeeded: false,
    attention: [
      { kind: 'deferred', reason: 'technical', deferredUntil: new Date(now + 60000).toISOString() },
    ],
  });
  expect(JSON.stringify(snapshot)).not.toContain('private-');
  rearm({ rearmed: true, deferredUntil: undefined });
  h.clock.advanceMs(60000);
  expect(h.services.missionControl.getNow(tenantId).attentionCounts).toMatchObject({
    needsSupervisor: 2,
    overdue: 0,
    deferred: 1,
  });
  rearm({ rearmed: true, attempts: 10 });
  expect(a.board().counts.overdueTasks).toBe(1);
});

it('counts planning without a task, ignores closed, stale attempts and terminal holds', async () => {
  const p = await crew([]);
  const a = await crew(['old', 'closed']);
  p.hold('plan', 'technical');
  a.hold('old', 'owner_decision');
  a.hold('closed', 'technical')({ closed: true });
  const { store } = h.services;
  const task = store.getTask(tenantId, a.id('old'))!;
  store.updateTask({ ...task, attempt: task.attempt + 1 });
  expect(a.board().attention).toEqual([]);
  expect(p.board()).toMatchObject({ ownerNeeded: false, attention: [{ kind: 'needsSupervisor' }] });
  store.updateCrewRun({
    ...store.getCrewRun(tenantId, p.runId)!,
    state: 'stopped',
    summary: { ownerNeeded: true },
  });
  expect(p.board()).toMatchObject({ ownerNeeded: false, attention: [] });
});

it('does not turn a snoozed author question into a summons or revive an answered question', async () => {
  const a = await crew(['a']);
  const until = h.clock.now().getTime() + 60000;
  a.hold('a', 'owner_decision', 1, until);
  expect(a.board()).toMatchObject({
    ownerNeeded: false,
    waitReason: 'input_deferred',
    attention: [{ kind: 'deferred', reason: 'owner_decision' }],
  });
  h.clock.advanceMs(60000);
  expect(a.board()).toMatchObject({ ownerNeeded: true, waitReason: 'waiting_on_github_author' });
  const { store } = h.services;
  const row = store.input('question', tenantId, a.runId, 'private-item-a')!;
  row.value.question.state = 'reply_pending_ack';
  store.saveInput(row);
  expect(a.board().attention).toEqual([]);
});

it('separates shared technical prerequisites from approvals and ignores stale worker blockers', async () => {
  const { runId, id, board } = await crew(['a', 'b']);
  const { store } = h.services;
  const scope = { tenantId, crewRunId: runId };
  store.putCrewRecord({
    ...scope,
    kind: 'request',
    key: 'tech',
    payload: {
      shared: true,
      blocker: { classification: 'in_scope_prerequisite', affectedTaskIds: [id('a')] },
    },
    result: { state: 'pending' },
  });
  store.putCrewRecord({
    ...scope,
    kind: 'blocker',
    key: 'old',
    payload: { taskId: id('b'), attempt: 0, kind: 'owner_decision' },
    result: {},
  });
  store.putCrewRecord({
    ...scope,
    kind: 'request',
    key: 'old',
    payload: { blockerId: 'old', affectedTaskIds: [id('b')] },
    result: { status: 'needs_decision' },
  });
  store.updateTask({ ...store.getTask(tenantId, id('b'))!, attempt: 1 });
  expect(board()).toMatchObject({
    ownerNeeded: false,
    counts: { needsSupervisorTasks: 1, needsAuthorTasks: 0 },
  });
});

it.each([false, true])(
  'folds decisions and amendments instead of counting immutable requests (shared=%s)',
  async (shared) => {
    const { runId, id, board } = await crew(['a']);
    const { store } = h.services;
    const affectedTaskIds = [id('a')];
    const scope = { tenantId, crewRunId: runId };
    const request = {
      ...scope,
      kind: 'request' as const,
      payload: shared
        ? { shared, blocker: { classification: 'owner_decision', affectedTaskIds } }
        : { affectedTaskIds },
      result: shared ? { state: 'pending', affectedTaskIds } : { status: 'needs_decision' },
    };
    store.putCrewRecord({ ...request, key: 'x' });
    expect(board().counts.needsAuthorTasks).toBe(1);
    store.putCrewRecord({
      ...scope,
      kind: 'decision',
      key: 'd',
      payload: shared
        ? { shared, changeRequestId: 'x', decision: 'approved' }
        : { requestId: 'x', decision: 'authorize' },
      result: {},
    });
    expect(board().ownerNeeded).toBe(false);
    store.putCrewRecord({ ...request, key: 'y' });
    store.putCrewRecord({
      ...scope,
      kind: 'amendment',
      key: 'm',
      payload: shared ? { shared, changeRequestId: 'y' } : { requestId: 'y' },
      result: {},
    });
    expect(board().counts.needsAuthorTasks).toBe(0);
  },
);
