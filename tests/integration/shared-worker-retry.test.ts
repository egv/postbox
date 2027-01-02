import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubQuestionThread, SharedBlocker } from '../../src/domain/shared';
import type { Task } from '../../src/domain/types';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import {
  applySharedWorkerFailure,
  reconcileSharedWorkerAttention,
} from '../../src/services/shared/shared-worker-attention';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import { envelope, hash, scopeInput, sharedHarness, tenant, tokens } from '../helpers/shared-026';
import {
  coordinationHarness,
  type Assignment,
  type CoordinationHarness,
} from '../helpers/shared-026.coordination';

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

  it('keeps an exhausted structured failure failed while raising operator triage', () => {
    fail();
    store.updateTask({ ...task(), state: 'failed', claimedBy: 'worker-b' });
    expect(fail({ blocker }).action).toBe('attention');
    expect(task()).toMatchObject({ attempt: 1, state: 'failed', claimedBy: null });
    expect(blockers()).toMatchObject([
      { payload: { attempt: 1, blocker, category }, result: { state: 'failed' } },
    ]);
    reconcile();
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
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

  it('restores a remaining worker hold only after the current verification wait clears', () => {
    setCap(1);
    insertTask(store, { id: 'task-b' });
    fail();
    fail({ taskId: 'task-b' });
    store.putSharedRun({ ...metadata(), waitReason: 'waiting_on_verification_checks' });
    resolve();
    reconcile();
    expect(metadata()).toMatchObject({
      waitReason: 'waiting_on_verification_checks',
      workerAttention: { holds: [{ taskId: 'task-b', attempt: 0 }] },
    });
    store.putSharedRun({ ...metadata(), waitReason: undefined });
    reconcile();
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
    const write = vi.spyOn(store, 'putSharedRun');
    reconcile();
    expect(write).not.toHaveBeenCalled();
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

describe.each(['memory', 'sqlite'] as const)('%s shared worker retry outcomes', (kind) => {
  let h: CoordinationHarness;

  beforeEach(async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });

  const task = () => h.store.getTask(tenant, h.ids.a)!;
  const metadata = () => h.store.getSharedRun(tenant, h.runId)!;
  const receipts = () =>
    h.store
      .listCrewRecords(tenant, h.runId)
      .filter((entry) =>
        ['shared_worker_retry', 'shared_worker_attention'].includes(String(entry.payload.source)),
      );
  const failureInput = (work: Assignment, note = 'tests failed', requestId = 'failed-work') => ({
    ...envelope(requestId),
    runId: h.runId,
    sessionId: work.sessionId,
    generation: work.generation,
    taskId: work.taskId!,
    assignmentId: work.assignmentId,
    attempt: work.attempt!,
    token: work.token,
    processInstanceId: work.processInstanceId,
    outcome: 'failed' as const,
    evidenceDigest: hash(note),
    note,
  });
  const status = () =>
    h.request('status', { contractVersion: '1.0', correlationId: 'status', runId: h.runId });
  const operatorRetry = (guidance = 'Apply the operator correction') =>
    new FactoryOperatorService(h.services).execute(
      'factory_task_retry',
      tokens.operator,
      { runId: h.runId, taskId: h.ids.a, guidance },
      'operator-retry',
    );
  async function claim(requestId = 'work-0') {
    const invitation = (await h.inbox('a', 'worker')).find((entry) => entry.taskId === h.ids.a)!;
    expect(invitation).toBeDefined();
    const response = await h.claim('a', invitation, requestId);
    expect(response.status).toBe(200);
    return response.body as unknown as Assignment;
  }
  async function fail(note = 'tests failed', requestId = 'failed-work') {
    const work = await claim('work-' + requestId);
    const input = failureInput(work, note, requestId);
    const response = await h.request('outcome', input, tokens.contributor);
    expect(response.status).toBe(200);
    return { work, input, response };
  }

  it('commits immutable attempt-0 outcome and rescue Git before publishing exactly one fresh attempt', async () => {
    const oldInvitation = (await h.inbox('a', 'worker'))[0]!;
    const work = await claim();
    const git = {
      tenantId: tenant,
      crewRunId: h.runId,
      taskId: h.ids.a,
      attempt: 0,
      baseSha: 'a'.repeat(40),
      reviewedSha: null,
      integratedSha: null,
      rescueRef: 'refs/postbox/rescue/attempt-0',
      updatedAt: h.clock.now().toISOString(),
    };
    h.store.upsertTaskAttemptGit(git);
    const input = failureInput(work, 'vitest failed in /private/source with token=secret');
    const response = await h.request('outcome', input, tokens.contributor);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      taskId: work.taskId,
      attempt: 0,
      state: 'failed',
      evidenceDigest: input.evidenceDigest,
    });
    expect(task()).toMatchObject({ attempt: 1, state: 'ready', claimedBy: null });
    const committed = metadata();
    expect(committed.coordination!.outcomes).toMatchObject([
      { taskId: h.ids.a, attempt: 0, assignmentId: work.assignmentId, outcome: 'failed' },
    ]);
    expect(committed.coordination!.outcomes[0]!.note).toBe(input.note);
    expect(h.store.getTaskAttemptGit(tenant, h.runId, h.ids.a, 0)).toEqual(git);
    expect(h.store.getTaskAttemptGit(tenant, h.runId, h.ids.a, 1)).toBeUndefined();
    expect(committed.coordination!.assignments).toMatchObject([
      { assignmentId: work.assignmentId, attempt: 0, state: 'completed' },
    ]);
    expect(h.store.getCrewMember(tenant, work.memberId)?.state).toBe('finished');
    expect(
      committed.coordination!.invitations.find(
        (entry) => entry.messageId === oldInvitation.messageId,
      )?.state,
    ).toBe('retired');
    expect(receipts()).toMatchObject([
      {
        kind: 'retry',
        payload: { automatic: true, attempt: 0, category: 'tests failed' },
        result: { attempt: 1 },
      },
    ]);
    expect(JSON.stringify(receipts())).not.toContain('secret');
    const offers = await h.inbox('a', 'worker');
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ taskId: h.ids.a, attempt: 1, kind: 'work_available' });
    expect(offers[0]!.messageId).not.toBe(oldInvitation.messageId);
    expect((await h.claim('a', oldInvitation, 'old-work')).status).not.toBe(200);
    const before = { metadata: metadata(), task: task(), receipts: receipts() };
    expect(await h.request('outcome', input, tokens.contributor)).toEqual(response);
    expect({ metadata: metadata(), task: task(), receipts: receipts() }).toEqual(before);
    const next = await claim('fresh-work');
    expect(next).toMatchObject({ attempt: 1 });
    expect(next.assignmentId).not.toBe(work.assignmentId);
    expect(next.token).not.toBe(work.token);
    const claimed = task();
    expect(await h.request('outcome', input, tokens.contributor)).toEqual(response);
    expect(task()).toEqual(claimed);
    expect(metadata().coordination!.outcomes).toEqual(committed.coordination!.outcomes);
  });

  it('lets only the original winner acknowledge retired work after another worker claims the retry', async () => {
    const { work } = await fail();
    const old = metadata().coordination!.invitations.find(
      (invitation) => invitation.assignmentId === work.assignmentId,
    )!;
    const offer = (await h.inbox('b', 'worker')).find((entry) => entry.taskId === h.ids.a)!;
    expect((await h.claim('b', offer, 'replacement')).status).toBe(200);
    const ack = {
      ...envelope('released-ack'),
      scopeId: 'scope',
      sessionId: work.sessionId,
      generation: work.generation,
      role: 'worker',
      messageIds: [old.messageId],
    };
    const claimed = task();
    const result = await h.request('inbox_ack', ack, tokens.contributor);
    expect(result).toMatchObject({ status: 200, body: { acknowledged: [old.messageId] } });
    expect(await h.request('inbox_ack', ack, tokens.contributor)).toEqual(result);
    expect(
      (
        await h.request(
          'inbox_ack',
          {
            ...ack,
            sessionId: h.b.sessionId,
            generation: h.b.generation,
          },
          tokens.other,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await h.request(
          'inbox_ack',
          {
            ...ack,
            messageIds: [offer.messageId],
          },
          tokens.contributor,
        )
      ).status,
    ).toBe(409);
    expect(task()).toEqual(claimed);
  });

  it.each([
    'tests failed',
    'typecheck failed',
    'lint failed',
    'command timed out',
    'Provider reported incomplete work',
    'tests failed; lint failed',
  ])('automatically retries the initial ordinary failure: %s', async (note) => {
    await fail(note);
    expect(task()).toMatchObject({ attempt: 1, state: 'ready', claimedBy: null });
    expect(metadata().waitReason ?? 'none').toBe('none');
    expect(receipts()).toHaveLength(1);
    expect(receipts()[0]).toMatchObject({ kind: 'retry', payload: { automatic: true } });
  });

  it.each([
    'index.lock',
    'sandbox',
    'cannot find module',
    'verification failed',
    'no edits',
    'runner commit failed',
    'rescue restore failed',
    'EACCES',
    'tests failed; sandbox',
  ])('retains actionable failure on attempt 0: %s', async (note) => {
    await fail(note);
    expect(task()).toMatchObject({ attempt: 0, state: 'failed' });
    expect(receipts()).toMatchObject([
      { kind: 'blocker', payload: { source: 'shared_worker_attention', attempt: 0 } },
    ]);
    expect(
      (await h.inbox('a', 'worker')).filter((entry) => entry.kind === 'work_available'),
    ).toEqual([]);
  });

  it.each([0, 1])('parks an otherwise eligible initial failure at cap %s', async (cap) => {
    const run = h.store.getCrewRun(tenant, h.runId)!;
    h.store.updateCrewRun({ ...run, config: { ...run.config, reviewIterationCap: cap } });
    await fail();
    expect(task()).toMatchObject({ attempt: 0, state: 'needs_human', claimedBy: null });
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
    expect(receipts()).toMatchObject([
      { kind: 'blocker', payload: { attempt: 0, category: 'tests failed' } },
    ]);
    expect(
      (await h.inbox('a', 'worker')).filter((entry) => entry.kind === 'work_available'),
    ).toEqual([]);
  });

  it.each(['tests failed', 'sandbox restricted the command'])(
    'exhausts the automatic attempt without issuing attempt 2: %s',
    async (note) => {
      const first = await fail();
      const second = await fail(note, 'retry-failed');
      expect(second.work.attempt).toBe(1);
      expect(task()).toMatchObject({ attempt: 1, state: 'needs_human', claimedBy: null });
      expect(metadata().waitReason).toBe('waiting_on_operator_triage');
      expect(
        metadata().coordination!.outcomes.map((entry) => [entry.attempt, entry.outcome]),
      ).toEqual([
        [0, 'failed'],
        [1, 'failed'],
      ]);
      expect(receipts()).toHaveLength(2);
      expect(receipts().find((entry) => entry.kind === 'blocker')).toMatchObject({
        payload: { attempt: 1, category: note },
      });
      const before = { metadata: metadata(), task: task(), receipts: receipts() };
      expect(await h.request('outcome', first.input, tokens.contributor)).toEqual(first.response);
      expect(await h.request('outcome', second.input, tokens.contributor)).toEqual(second.response);
      expect({ metadata: metadata(), task: task(), receipts: receipts() }).toEqual(before);
      expect(
        (await h.inbox('a', 'worker')).filter((entry) => entry.kind === 'work_available'),
      ).toEqual([]);
    },
  );

  it('returns a failed retry receipt and lets the released worker request the prerequisite once', async () => {
    await fail();
    const work = await claim('retry-work');
    const failure = failureInput(work, 'tests failed', 'retry-blocked');
    const prerequisite: SharedBlocker = {
      classification: 'in_scope_prerequisite',
      affectedTaskIds: [h.ids.a],
      reason: 'Prepare the missing test fixture',
      evidenceDigest: failure.evidenceDigest,
    };
    const input = { ...failure, blocker: prerequisite };
    const response = await h.request('outcome', input, tokens.contributor);
    expect(response).toMatchObject({
      status: 200,
      body: { taskId: h.ids.a, attempt: 1, state: 'failed', blocker: prerequisite },
    });
    expect(task()).toMatchObject({ attempt: 1, state: 'failed', claimedBy: null });
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
    const history = receipts();
    expect(history.find((entry) => entry.kind === 'blocker')).toMatchObject({
      payload: { attempt: 1, blocker: prerequisite },
      result: { state: 'failed' },
    });

    const invitation = metadata().coordination!.invitations.find(
      (entry) => entry.assignmentId === work.assignmentId,
    )!;
    const ack = {
      ...envelope('retry-ack'),
      scopeId: 'scope',
      sessionId: work.sessionId,
      generation: work.generation,
      role: 'worker',
      messageIds: [invitation.messageId],
    };
    const acknowledged = await h.request('inbox_ack', ack, tokens.contributor);
    expect(acknowledged.status).toBe(200);
    expect(await h.request('inbox_ack', ack, tokens.contributor)).toEqual(acknowledged);
    const change = { ...envelope('retry-change'), runId: h.runId, blocker: prerequisite };
    const requested = await h.request('change_request', change, tokens.contributor);
    expect(requested).toMatchObject({ status: 200, body: { state: 'pending' } });
    expect(await h.request('change_request', change, tokens.contributor)).toEqual(requested);
    expect(
      h.store.listCrewRecords(tenant, h.runId).filter((entry) => entry.kind === 'request'),
    ).toMatchObject([{ payload: { blocker: prerequisite } }]);
    expect(await h.request('outcome', input, tokens.contributor)).toEqual(response);
    expect(task()).toMatchObject({ attempt: 1, state: 'blocked' });
    expect(metadata().waitReason).toBe('waiting_on_operator_triage');
    expect(receipts()).toEqual(history);
  });

  it('clears exhausted worker attention after an operator retry while preserving prior failures', async () => {
    await fail();
    await fail('lint failed', 'retry-failed');
    const outcomes = metadata().coordination!.outcomes;
    const history = receipts();
    expect(await operatorRetry()).toMatchObject({ attempt: 2, state: 'ready' });
    expect((await status()).status).toBe(200);
    expect(metadata().waitReason).toBe('none');
    expect(metadata().coordination!.outcomes).toEqual(outcomes);
    expect(receipts()).toEqual(history);
    const offers = await h.inbox('a', 'worker');
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ taskId: h.ids.a, attempt: 2 });
    const manual = await fail('tests failed', 'manual-failed');
    expect(manual.work.attempt).toBe(2);
    expect(task()).toMatchObject({ attempt: 2, state: 'failed' });
    expect(metadata().waitReason).toBe('none');
    expect(receipts().filter((entry) => entry.kind === 'retry')).toHaveLength(1);
  });

  it('does not treat a manual attempt-1 failure as an automatic retry exhaustion', async () => {
    await fail('runner commit failed');
    expect(await operatorRetry()).toMatchObject({ attempt: 1, state: 'ready' });
    await fail('tests failed', 'manual-failed');
    expect(task()).toMatchObject({ attempt: 1, state: 'failed' });
    expect(metadata().waitReason ?? 'none').toBe('none');
    expect(receipts().filter((entry) => entry.kind === 'retry')).toEqual([]);
  });

  it('rejects changed payloads and stale producer authority after exact committed replay advances work', async () => {
    const { input, response } = await fail();
    const before = { metadata: metadata(), task: task(), receipts: receipts() };
    expect(
      (await h.request('outcome', { ...input, note: 'lint failed' }, tokens.contributor)).body.code,
    ).toBe('CONFLICT');
    expect(
      (
        await h.request(
          'outcome',
          { ...input, requestId: 'uncommitted-replay' },
          tokens.contributor,
        )
      ).body.code,
    ).toBe('STALE_ASSIGNMENT');
    for (const patch of [
      { token: 'wrong-token' },
      { processInstanceId: 'wrong-process' },
      { generation: input.generation + 1 },
      { taskId: h.ids.b },
      { attempt: 1 },
    ])
      expect(
        (await h.request('outcome', { ...input, ...patch }, tokens.contributor)).status,
      ).not.toBe(200);
    expect((await h.request('outcome', input, tokens.other)).status).not.toBe(200);
    expect(await h.request('outcome', input, tokens.contributor)).toEqual(response);
    expect({ metadata: metadata(), task: task(), receipts: receipts() }).toEqual(before);
  });

  it.each(['credential', 'session', 'grant'] as const)(
    'denies cached outcome replay after %s authority is revoked',
    async (authority) => {
      const { input } = await fail();
      if (authority === 'credential')
        h.shared.credentials[1]!.revokedAt = h.clock.now().toISOString();
      else if (authority === 'session') {
        const session = h.store.getSharedSession(tenant, input.sessionId)!;
        h.store.putSharedSession({ ...session, generation: session.generation + 1 });
      } else {
        const grant = h.store.getSharedGrant(tenant, 'scope', 'pool-a')!;
        h.store.putSharedGrant({ ...grant, enabled: false });
      }
      expect((await h.request('outcome', input, tokens.contributor)).status).not.toBe(200);
      expect(task()).toMatchObject({ attempt: 1, state: 'ready' });
      expect(metadata().coordination!.outcomes).toHaveLength(1);
    },
  );

  it.each(['structured blocker', 'verification policy', 'waiting candidate'] as const)(
    'keeps %s failures in their existing handling path',
    async (exclusion) => {
      const work = await claim();
      const input = failureInput(work);
      const record = metadata();
      if (exclusion === 'verification policy')
        record.effectiveVerificationPolicy = {
          policyVersion: '1',
          policyDigest: hash('policy'),
          rules: [],
          checks: {},
          stageChecks: { work: [], review: [], qa: [] },
        };
      if (exclusion === 'waiting candidate')
        record.coordination!.waitingCandidates = [
          {
            waitingCandidateId: 'waiting-candidate',
            originalAssignmentId: work.assignmentId,
            originalProducerMemberId: work.memberId,
            originalProducerUserId: 'user-a',
            taskId: h.ids.a,
            workAttempt: 0,
            baseSha: 'a'.repeat(40),
            commitSha: 'b'.repeat(40),
            treeSha: 'c'.repeat(40),
            sourceDigest: hash('source'),
            policyDigest: hash('policy'),
            requiredChecks: ['test'],
            requiredChecksDigest: hash('checks'),
            unavailableCheckIds: [],
            transferKey: 'candidate',
            verificationJobIds: [],
            resumeState: 'checks_failed',
            createdAt: h.clock.now().toISOString(),
            updatedAt: h.clock.now().toISOString(),
          },
        ];
      h.store.putSharedRun(record);
      const blocked =
        exclusion === 'structured blocker'
          ? { blocker: { ...blocker, affectedTaskIds: [h.ids.a] } }
          : {};
      expect(
        (await h.request('outcome', { ...input, ...blocked }, tokens.contributor)).status,
      ).toBe(200);
      expect(task()).toMatchObject({ attempt: 0, state: 'failed' });
      expect(receipts().filter((entry) => entry.kind === 'retry')).toEqual([]);
      expect(metadata().coordination!.outcomes).toMatchObject([
        { attempt: 0, outcome: 'failed', ...blocked },
      ]);
      expect(
        (await h.inbox('a', 'worker')).filter((entry) => entry.kind === 'work_available'),
      ).toEqual([]);
    },
  );

  it('rolls back the outcome, task, member and retry receipt if the transition cannot persist', async () => {
    const work = await claim();
    const input = failureInput(work);
    const before = {
      task: task(),
      metadata: metadata(),
      member: h.store.getCrewMember(tenant, work.memberId),
      receipts: receipts(),
    };
    const write = vi.spyOn(h.store, 'putCrewRecord').mockImplementationOnce(() => {
      throw new Error('retry write failed');
    });
    expect((await h.request('outcome', input, tokens.contributor)).status).toBe(500);
    write.mockRestore();
    expect({
      task: task(),
      metadata: metadata(),
      member: h.store.getCrewMember(tenant, work.memberId),
      receipts: receipts(),
    }).toEqual(before);
    expect((await h.request('outcome', input, tokens.contributor)).status).toBe(200);
    expect(task()).toMatchObject({ attempt: 1, state: 'ready' });
  });
});
