import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubQuestionThread, SharedBlocker } from '../../src/domain/shared';
import type { Task } from '../../src/domain/types';
import {
  applySharedWorkerFailure,
  reconcileSharedWorkerAttention,
} from '../../src/services/shared/shared-worker-attention';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import { scopeInput, sharedHarness, tenant } from '../helpers/shared-026';

const tenantId = tenant;
const runId = 'worker-retry-run';
const now = '2026-12-01T10:00:00.000Z';
const later = '2026-12-01T10:01:00.000Z';
const category = 'sandbox restricted the command';
const blocker: SharedBlocker = {
  classification: 'owner_decision',
  reason: 'Confirm the deployment boundary; keep this exact category text.',
  affectedTaskIds: ['task-a'],
  evidenceDigest: 'a'.repeat(64),
};
const question = (patch: Partial<GitHubQuestionThread> = {}): GitHubQuestionThread => ({
  questionId: 'question-a',
  runId,
  taskId: 'task-a',
  githubIssueNumber: 30,
  question: 'Which behavior should we preserve?',
  reasonCategory: 'user_behavior_scope',
  impactedBoundary: 'User-facing behavior',
  askedAt: now,
  status: 'open',
  ...patch,
});

function seed(store: Store, cap = 3) {
  store.insertCrewRun({
    id: runId,
    tenantId,
    brief: 'Retry failed worker work',
    workingContext: { repoPath: '/tmp/worker-retry', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: cap, models: {} },
    state: 'executing',
    summary: null,
    createdAt: now,
    updatedAt: now,
  });
  store.putSharedRun({
    tenantId,
    runId,
    scopeId: 'scope',
    parentIssueId: '30',
    planningAttempt: 0,
    planningState: 'complete',
    projectionState: 'pending',
    taskLabels: {},
    memberIdentities: [],
    waitReason: 'none',
  });
  insertTask(store);
}

function insertTask(store: Store, patch: Partial<Task> = {}) {
  store.insertTask({
    id: 'task-a',
    tenantId,
    crewRunId: runId,
    description: 'Implement a correction',
    dependsOn: [],
    state: 'failed',
    attempt: 0,
    claimedBy: 'worker-a',
    createdAt: now,
    updatedAt: now,
    ...patch,
  });
}

describe.each(['memory', 'sqlite'] as const)('%s shared worker retry helpers', (kind) => {
  let store: Store;
  let root: string;
  let dbPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'shared-worker-retry-'));
    dbPath = join(root, 'state.sqlite');
    store = kind === 'memory' ? new MemoryStore() : new SqliteStore(dbPath);
    seed(store);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    store?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  const task = (taskId = 'task-a') => store.getTask(tenantId, taskId)!;
  const metadata = () => store.getSharedRun(tenantId, runId)!;
  const run = () => store.getCrewRun(tenantId, runId)!;
  const records = () => store.listCrewRecords(tenantId, runId);
  const retries = () => records().filter((r) => r.payload.source === 'shared_worker_retry');
  const blockers = () => records().filter((r) => r.payload.source === 'shared_worker_attention');
  const fail = (patch: Partial<Parameters<typeof applySharedWorkerFailure>[1]> = {}) =>
    applySharedWorkerFailure(store, {
      tenantId,
      runId,
      taskId: 'task-a',
      attempt: task().attempt,
      eligible: true,
      category,
      now,
      ...patch,
    });
  const reconcile = () => reconcileSharedWorkerAttention(store, { tenantId, runId, now: later });
  const setCap = (cap: number) =>
    store.updateCrewRun({ ...run(), config: { ...run().config, reviewIterationCap: cap } });
  const resolve = (taskId = 'task-a', patch: Partial<Task> = {}) =>
    store.updateTask({
      ...task(taskId),
      state: 'ready',
      claimedBy: null,
      attempt: task(taskId).attempt + 1,
      updatedAt: later,
      ...patch,
    });
  const exhaust = () => {
    expect(fail().action).toBe('retry');
    store.updateTask({ ...task(), state: 'failed', claimedBy: 'worker-b', updatedAt: later });
    expect(fail({ now: later }).action).toBe('attention');
  };

  it('persists one automatic retry separately from its attempt number and ignores duplicate failure delivery', () => {
    expect(fail()).toMatchObject({
      action: 'retry',
      task: { state: 'ready', attempt: 1, claimedBy: null },
    });
    expect(task()).toMatchObject({ state: 'ready', attempt: 1, claimedBy: null });
    expect(retries()).toMatchObject([
      {
        kind: 'retry',
        payload: { taskId: 'task-a', attempt: 0, automatic: true, category },
        result: { attempt: 1 },
      },
    ]);
    const saved = { task: task(), metadata: metadata(), records: records() };
    fail({ attempt: 0, now: later });
    expect({ task: task(), metadata: metadata(), records: records() }).toEqual(saved);
    expect(blockers()).toHaveLength(0);
    expect(metadata().waitReason).toBe('none');
  });

  it.each([0, 1, -1])('raises triage for an eligible first failure when cap is %s', (cap) => {
    setCap(cap);
    expect(fail().action).toBe('attention');
    expect(task()).toMatchObject({ state: 'needs_human', attempt: 0, claimedBy: null });
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
    expect(retries()).toHaveLength(0);
    expect(blockers()).toMatchObject([
      { kind: 'blocker', payload: { taskId: 'task-a', attempt: 0, category } },
    ]);
  });

  it('exhausts only the automatically issued attempt and preserves its new failure category', () => {
    fail();
    store.updateTask({ ...task(), state: 'failed', claimedBy: 'worker-b' });
    const secondCategory = 'tests failed; command timed out';
    expect(fail({ eligible: false, category: secondCategory }).action).toBe('attention');
    expect(task()).toMatchObject({ state: 'needs_human', attempt: 1, claimedBy: null });
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
    expect(blockers()[0]?.payload).toMatchObject({ attempt: 1, category: secondCategory });
    const saved = { task: task(), metadata: metadata(), records: records() };
    fail({ now: later });
    expect({ task: task(), metadata: metadata(), records: records() }).toEqual(saved);
  });

  it('leaves a manual attempt-1 failure failed even when the category is eligible', () => {
    store.updateTask({ ...task(), attempt: 1 });
    expect(fail().action).toBe('failed');
    expect(task()).toMatchObject({ state: 'failed', attempt: 1, claimedBy: 'worker-a' });
    expect(metadata().waitReason).toBe('none');
    expect(retries()).toHaveLength(0);
    expect(blockers()).toHaveLength(1);
  });

  it('does not infer automatic provenance from an unrelated manual retry receipt', () => {
    store.putCrewRecord({
      tenantId,
      crewRunId: runId,
      kind: 'retry',
      key: 'operator-retry',
      payload: { taskId: 'task-a', attempt: 0, automatic: false },
      result: { attempt: 1 },
    });
    store.updateTask({ ...task(), attempt: 1 });
    expect(fail().action).toBe('failed');
    expect(task().state).toBe('failed');
    expect(metadata().waitReason).toBe('none');
  });

  it('retains a noneligible failure and makes its blocker receipt idempotent', () => {
    const exactCategory = 'A category with punctuation: dependencies / policy';
    expect(fail({ eligible: false, category: exactCategory }).action).toBe('failed');
    const saved = records();
    fail({ eligible: false, category: exactCategory, now: later });
    expect(records()).toEqual(saved);
    expect(blockers()[0]?.payload).toMatchObject({ category: exactCategory, attempt: 0 });
    expect(task()).toMatchObject({ state: 'failed', attempt: 0 });
    expect(metadata().waitReason).toBe('none');
  });

  it('preserves structured blockers and never automatically retries an initial structured failure', () => {
    const original = structuredClone(blocker);
    expect(fail({ blocker }).action).toBe('failed');
    expect(task()).toMatchObject({ state: 'failed', attempt: 0 });
    expect(blockers()[0]?.payload).toMatchObject({ category, blocker: original });
    expect(blocker).toEqual(original);
    expect(retries()).toHaveLength(0);
    fail({ blocker, now: later });
    expect(blockers()).toHaveLength(1);
  });

  it('keeps structured evidence when the automatically issued attempt is exhausted', () => {
    fail();
    store.updateTask({ ...task(), state: 'failed' });
    expect(fail({ blocker }).action).toBe('attention');
    expect(task()).toMatchObject({ attempt: 1, state: 'needs_human' });
    expect(blockers()[0]?.payload).toMatchObject({ blocker, category });
  });

  it('uses a persisted structured outcome blocker even when the caller omits it', () => {
    store.putSharedRun({
      ...metadata(),
      coordination: {
        coordinatorActorId: 'coordinator',
        invitations: [],
        assignments: [],
        outcomes: [
          {
            taskId: 'task-a',
            attempt: 0,
            assignmentId: 'work-0',
            outcome: 'failed',
            blocker,
            evidenceDigest: blocker.evidenceDigest,
            checks: [],
            checksDigest: 'b'.repeat(64),
            artifacts: [],
            completedAt: now,
          },
        ],
        reviewBindings: [],
        quarantines: [],
        recoveries: [],
        invitationGeneration: 0,
      },
    });
    const outcome = metadata().coordination!.outcomes[0];
    expect(fail().action).toBe('failed');
    expect(task()).toMatchObject({ state: 'failed', attempt: 0 });
    expect(blockers()[0]?.payload).toMatchObject({ blocker, category });
    expect(metadata().coordination!.outcomes[0]).toEqual(outcome);
  });

  it('ignores a stale attempt, a task from another run, and terminal runs', () => {
    expect(fail({ attempt: 2 }).action).toBe('ignored');
    insertTask(store, { id: 'foreign-task', crewRunId: 'other-run' });
    expect(fail({ taskId: 'foreign-task' }).action).toBe('ignored');
    store.updateCrewRun({ ...run(), state: 'stopped' });
    expect(fail().action).toBe('ignored');
    expect(task()).toMatchObject({ state: 'failed', attempt: 0 });
    expect(records()).toEqual([]);
  });

  it('uses independent task/attempt blocker keys for multiple failures', () => {
    setCap(1);
    insertTask(store, { id: 'task-b' });
    fail();
    fail({ taskId: 'task-b', attempt: 0 });
    fail({ taskId: 'task-b', attempt: 0, now: later });
    expect(blockers()).toHaveLength(2);
    expect(new Set(blockers().map((r) => r.key)).size).toBe(2);
    expect(
      blockers()
        .map((r) => r.payload.taskId)
        .sort(),
    ).toEqual(['task-a', 'task-b']);
  });

  it('resolves attention after an operator retry without changing historical receipts', () => {
    exhaust();
    const history = records();
    resolve();
    reconcile();
    expect(task()).toMatchObject({ state: 'ready', attempt: 2 });
    expect(metadata().waitReason).toBe('none');
    expect(records()).toEqual(history);
    const saved = metadata();
    reconcile();
    expect(metadata()).toEqual(saved);
  });

  it('resolves an amended task at the same attempt and restores the previous wait reason', () => {
    store.putSharedRun({ ...metadata(), waitReason: 'waiting_on_peer_run' });
    setCap(1);
    fail();
    resolve('task-a', { state: 'blocked', attempt: 0 });
    reconcile();
    expect(metadata().waitReason).toBe('waiting_on_peer_run');
    expect(task()).toMatchObject({ state: 'blocked', attempt: 0 });
  });

  it('does not recreate resolved attention on a stale same-attempt failure replay', () => {
    setCap(1);
    fail();
    resolve('task-a', { state: 'blocked', attempt: 0 });
    reconcile();
    const saved = { task: task(), metadata: metadata(), records: records() };
    fail({ attempt: 0, now: later });
    expect({ task: task(), metadata: metadata(), records: records() }).toEqual(saved);
    expect(metadata().waitReason).toBe('none');
  });

  it('retains triage until every automatic worker hold has resolved', () => {
    setCap(1);
    insertTask(store, { id: 'task-b' });
    fail();
    fail({ taskId: 'task-b', attempt: 0 });
    resolve();
    reconcile();
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
    expect(task('task-b').state).toBe('needs_human');
    resolve('task-b');
    reconcile();
    expect(metadata().waitReason).toBe('none');
    expect(blockers()).toHaveLength(2);
  });

  it('clears retained worker triage after a separate manual failure is retried later', () => {
    exhaust();
    insertTask(store, { id: 'manual-task', attempt: 1 });
    expect(fail({ taskId: 'manual-task', attempt: 1 }).action).toBe('failed');
    const history = records();
    resolve();
    reconcile();
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
    expect(task('manual-task').state).toBe('failed');
    resolve('manual-task');
    reconcile();
    expect(metadata().waitReason).toBe('none');
    expect(records()).toEqual(history);
  });

  it('clears retained worker triage after a transient independent decision is resolved', () => {
    exhaust();
    store.putSharedRun({
      ...metadata(),
      reconciliation: { decisions: { 'git-preparation:peer': 'Inspect the peer conflict' } },
    });
    resolve();
    reconcile();
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
    expect(metadata().reconciliation?.decisions).toEqual({
      'git-preparation:peer': 'Inspect the peer conflict',
    });
    store.putSharedRun({ ...metadata(), reconciliation: { decisions: {} } });
    reconcile();
    expect(metadata().waitReason).toBe('none');
  });

  it('never clears triage that predates the first worker hold', () => {
    store.putSharedRun({ ...metadata(), waitReason: 'waiting_on_operator_triage' });
    exhaust();
    resolve();
    reconcile();
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
  });

  it.each(['manual pause', 'decision', 'failed task', 'owner', 'projection', 'delivery'])(
    'preserves a separate %s hold added after worker attention',
    (hold) => {
      exhaust();
      if (hold === 'manual pause')
        store.updateCrewRun({ ...run(), state: 'paused', summary: { manualPause: true } });
      if (hold === 'decision')
        store.putSharedRun({
          ...metadata(),
          reconciliation: { decisions: { 'git-preparation:peer': 'Inspect the peer conflict' } },
        });
      if (hold === 'failed task') insertTask(store, { id: 'other-failure', attempt: 1 });
      if (hold === 'owner') store.putSharedRun({ ...metadata(), ownerNeeded: true });
      if (hold === 'projection')
        store.putSharedRun({ ...metadata(), projectionState: 'uncertain' });
      if (hold === 'delivery')
        store.putSharedRun({
          ...metadata(),
          deliveryWriteClaimMetadata: {
            [`pull-request:postbox/run-${runId}`]: { claimedAt: now, attempts: 3 },
          },
        });
      const currentRun = run();
      resolve();
      reconcile();
      expect(metadata().waitReason).toBe('waiting_on_operator_triage');
      expect(run()).toEqual(currentRun);
      if (hold === 'decision')
        expect(metadata().reconciliation?.decisions).toEqual({
          'git-preparation:peer': 'Inspect the peer conflict',
        });
      if (hold === 'owner') expect(metadata().ownerNeeded).toBe(true);
    },
  );

  it('does not treat ordinary QA rework as a separate triage hold', () => {
    exhaust();
    store.putSharedRun({ ...metadata(), qaState: 'failed' });
    resolve();
    reconcile();
    expect(metadata()).toMatchObject({ waitReason: 'none', qaState: 'failed' });
  });

  it('restores a prior author hold with ownerNeeded unchanged', () => {
    store.putSharedRun({
      ...metadata(),
      waitReason: 'waiting_on_github_author',
      ownerNeeded: true,
      questions: [question()],
    });
    exhaust();
    expect(metadata().ownerNeeded).toBe(true);
    resolve();
    reconcile();
    expect(metadata()).toMatchObject({ waitReason: 'waiting_on_github_author', ownerNeeded: true });
  });

  it.each(['answered', 'superseded'] as const)(
    'clears a prior author hold whose question was %s during worker triage',
    (status) => {
      store.putSharedRun({
        ...metadata(),
        waitReason: 'waiting_on_github_author',
        ownerNeeded: true,
        questions: [question()],
      });
      exhaust();
      const history = records();
      // Answer recovery cannot clear the author flags while the worker owns the scalar wait.
      store.putSharedRun({ ...metadata(), questions: [question({ status })] });
      if (kind === 'sqlite') {
        store.close();
        store = new SqliteStore(dbPath);
      }
      expect(metadata()).toMatchObject({
        waitReason: 'waiting_on_operator_triage',
        ownerNeeded: true,
      });
      resolve();
      reconcile();
      expect(metadata()).toMatchObject({ waitReason: 'none', ownerNeeded: false });
      expect(metadata()).not.toHaveProperty('workerAttention');
      expect(records()).toEqual(history);
      const saved = metadata();
      reconcile();
      expect(metadata()).toEqual(saved);
    },
  );

  it('does not use stale author flags as evidence of an open question', () => {
    store.putSharedRun({
      ...metadata(),
      waitReason: 'waiting_on_github_author',
      ownerNeeded: true,
    });
    exhaust();
    resolve();
    reconcile();
    expect(metadata()).toMatchObject({ waitReason: 'none', ownerNeeded: false });
  });

  it('restores author attention while another question is still open', () => {
    store.putSharedRun({
      ...metadata(),
      waitReason: 'waiting_on_github_author',
      ownerNeeded: true,
      questions: [question(), question({ questionId: 'question-b', taskId: 'task-b' })],
    });
    exhaust();
    const current = metadata();
    current.questions![0]!.status = 'answered';
    store.putSharedRun(current);
    resolve();
    reconcile();
    expect(metadata()).toMatchObject({ waitReason: 'waiting_on_github_author', ownerNeeded: true });
    expect(metadata().questions![1]!.status).toBe('open');
  });

  it.each(['escalated', 'superseded'] as const)(
    'revalidates a linked %s pact before restoring author attention',
    (state) => {
      store.putCrossCrewPact({
        pactId: 'pact',
        tenantId,
        scopeId: 'scope',
        proposerRunId: 'peer-run',
        targetRunId: runId,
        arbiterMode: 'hybrid',
        kind: 'escalate',
        terms: {
          reason: 'Parents disagree',
          reasonCategory: 'user_behavior_scope',
          question: 'Which behavior should both crews preserve?',
          impactedBoundary: 'User-facing behavior',
        },
        state: 'escalated',
        round: 1,
        expiresAt: later,
        createdAt: now,
        updatedAt: now,
      });
      store.putSharedRun({
        ...metadata(),
        waitReason: 'waiting_on_github_author',
        ownerNeeded: true,
        pactQuestions: { pact: 'peer-question' },
      });
      exhaust();
      store.putCrossCrewPact({
        ...store.getCrossCrewPact(tenantId, 'scope', 'pact')!,
        state,
        updatedAt: later,
      });
      resolve();
      reconcile();
      expect(metadata()).toMatchObject({
        waitReason: state === 'escalated' ? 'waiting_on_github_author' : 'none',
        ownerNeeded: state === 'escalated',
      });
    },
  );

  it.each(['manual pause', 'decision', 'change request'] as const)(
    'retains a separate %s hold when the prior author question is answered',
    (hold) => {
      store.putSharedRun({
        ...metadata(),
        waitReason: 'waiting_on_github_author',
        ownerNeeded: true,
        questions: [question()],
      });
      exhaust();
      if (hold === 'manual pause')
        store.updateCrewRun({ ...run(), state: 'paused', summary: { manualPause: true } });
      if (hold === 'decision')
        store.putSharedRun({
          ...metadata(),
          reconciliation: { decisions: { 'git-preparation:peer': 'Inspect the peer conflict' } },
        });
      if (hold === 'change request')
        store.putCrewRecord({
          tenantId,
          crewRunId: runId,
          kind: 'request',
          key: 'independent-change',
          payload: { shared: true, blocker },
          result: { state: 'pending' },
        });
      store.putSharedRun({ ...metadata(), questions: [question({ status: 'answered' })] });
      const currentRun = run();
      const history = records();
      resolve();
      reconcile();
      expect(metadata()).toMatchObject({
        waitReason: 'waiting_on_operator_triage',
        ownerNeeded: true,
        workerAttention: { holds: [] },
      });
      expect(run()).toEqual(currentRun);
      expect(records()).toEqual(history);
      const saved = metadata();
      reconcile();
      expect(metadata()).toEqual(saved);

      if (hold === 'manual pause')
        store.updateCrewRun({ ...run(), state: 'executing', summary: null });
      if (hold === 'decision')
        store.putSharedRun({ ...metadata(), reconciliation: { decisions: {} } });
      if (hold === 'change request')
        store.putCrewRecord({
          tenantId,
          crewRunId: runId,
          kind: 'amendment',
          key: 'resolve-change',
          payload: { changeRequestId: 'independent-change' },
          result: { state: 'applied' },
        });
      reconcile();
      expect(metadata()).toMatchObject({ waitReason: 'none', ownerNeeded: false });
      expect(metadata()).not.toHaveProperty('workerAttention');
    },
  );

  it('does not overwrite a newer wait reason when clearing worker attention', () => {
    exhaust();
    store.putSharedRun({
      ...metadata(),
      waitReason: 'waiting_on_github_author',
      ownerNeeded: true,
    });
    resolve();
    reconcile();
    expect(metadata()).toMatchObject({ waitReason: 'waiting_on_github_author', ownerNeeded: true });
  });

  it.each(['retry', 'attention'] as const)(
    'rolls back %s when its ledger write fails',
    (action) => {
      if (action === 'attention') setCap(1);
      const before = { task: task(), metadata: metadata(), records: records() };
      const write = vi.spyOn(store, 'putCrewRecord').mockImplementationOnce(() => {
        throw new Error('injected ledger failure');
      });
      expect(() => fail()).toThrow('injected ledger failure');
      write.mockRestore();
      expect({ task: task(), metadata: metadata(), records: records() }).toEqual(before);
      expect(fail().action).toBe(action);
    },
  );

  it('rolls back the task and blocker if attention metadata cannot be persisted', () => {
    setCap(1);
    const before = { task: task(), metadata: metadata(), records: records() };
    const write = vi.spyOn(store, 'putSharedRun').mockImplementationOnce(() => {
      throw new Error('injected metadata failure');
    });
    expect(() => fail()).toThrow('injected metadata failure');
    write.mockRestore();
    expect({ task: task(), metadata: metadata(), records: records() }).toEqual(before);
    expect(fail().action).toBe('attention');
  });

  it('rolls back automatic provenance if the task update fails after its receipt is written', () => {
    const before = { task: task(), metadata: metadata(), records: records() };
    const write = vi.spyOn(store, 'updateTask').mockImplementationOnce(() => {
      expect(retries()).toHaveLength(1);
      throw new Error('injected task failure');
    });
    expect(() => fail()).toThrow('injected task failure');
    write.mockRestore();
    expect({ task: task(), metadata: metadata(), records: records() }).toEqual(before);
    expect(fail().action).toBe('retry');
  });

  it.each(['retry', 'attention'] as const)(
    'participates in an enclosing %s transaction',
    (action) => {
      if (action === 'attention') setCap(1);
      const before = { task: task(), metadata: metadata(), records: records() };
      expect(() =>
        store.transaction(() => {
          fail();
          throw new Error('outer rollback');
        }),
      ).toThrow('outer rollback');
      expect({ task: task(), metadata: metadata(), records: records() }).toEqual(before);
    },
  );

  it('rolls back attention cleanup with an enclosing operator retry', () => {
    exhaust();
    const before = { task: task(), metadata: metadata(), records: records() };
    expect(() =>
      store.transaction(() => {
        resolve();
        reconcile();
        throw new Error('operator rollback');
      }),
    ).toThrow('operator rollback');
    expect({ task: task(), metadata: metadata(), records: records() }).toEqual(before);
  });

  if (kind === 'sqlite') {
    it('reopens automatic provenance and active attention without confusing a manual attempt', () => {
      fail();
      insertTask(store, { id: 'manual-task', attempt: 1 });
      store.close();
      store = new SqliteStore(dbPath);
      expect(retries()).toHaveLength(1);
      store.updateTask({ ...task(), state: 'failed' });
      expect(fail().action).toBe('attention');
      expect(fail({ taskId: 'manual-task', attempt: 1 }).action).toBe('failed');
      expect(task('manual-task').state).toBe('failed');
      store.close();
      store = new SqliteStore(dbPath);
      expect(task()).toMatchObject({ state: 'needs_human', attempt: 1 });
      expect(metadata().waitReason).toBe('waiting_on_operator_triage');
      resolve();
      resolve('manual-task');
      reconcile();
      expect(metadata().waitReason).toBe('none');
      expect(retries()).toHaveLength(1);
      expect(blockers()).toHaveLength(2);
    });
  }
});

describe.each(['memory', 'sqlite'] as const)('%s worker attention in Mission Control', (kind) => {
  it.each(['capped', 'exhausted'] as const)(
    'projects %s automatic work into operator triage',
    async (failure) => {
      const h = await sharedHarness(kind, { inProcess: true });
      try {
        expect((await h.request('scope_put', scopeInput())).status).toBe(200);
        seed(h.store, failure === 'capped' ? 1 : 3);
        const input = {
          tenantId,
          runId,
          taskId: 'task-a',
          attempt: 0,
          eligible: true,
          category,
          now,
        };
        if (failure === 'exhausted') {
          applySharedWorkerFailure(h.store, input);
          const task = h.store.getTask(tenantId, 'task-a')!;
          h.store.updateTask({ ...task, state: 'failed' });
          input.attempt = 1;
        }
        expect(applySharedWorkerFailure(h.store, input).action).toBe('attention');
        const scopes = new Set(['scope']);
        const board = h.services.missionControl.getBoard(tenantId, runId, scopes);
        expect(board).toMatchObject({
          bucket: 'needs_attention',
          waitReason: 'waiting_on_operator_triage',
          tasks: [
            { taskId: 'task-a', state: 'needs_human', waitReason: 'waiting_on_operator_triage' },
          ],
        });
        const snapshot = h.services.missionControl.getNow(tenantId, {}, scopes);
        expect(snapshot.buckets.needsAttention.map((entry) => entry.runId)).toContain(runId);
        expect(snapshot.attentionCounts.needsTriage).toBe(1);
      } finally {
        await h.close();
      }
    },
  );
});
