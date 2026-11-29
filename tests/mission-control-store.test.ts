import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  QuotaWindowState,
  ReviewFinding,
  RunGitState,
  TaskAttemptGitRecord,
  TaskDecisionRecord,
} from '../src/domain/wave1-types';
import { MemoryStore } from '../src/store/memory';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import type { Store } from '../src/store/store';

const backends: Array<[string, () => Store]> = [
  ['memory', () => new MemoryStore()],
  ['sqlite', () => new SqliteStore(':memory:')],
];
const time = '2026-11-27T12:00:00.000Z';
const later = '2026-11-27T12:01:00.000Z';
const tenantId = 'team';
const crewRunId = 'run';
const taskId = 'task';
const decision: TaskDecisionRecord = {
  id: 'decision',
  tenantId,
  crewRunId,
  taskId,
  decisionClass: 'B',
  question: 'Which default?',
  choice: 'Use the existing policy.',
  rationale: 'Preserve existing behavior.',
  alternativesRejected: ['Use a "new" default', 'Defer\nuntil later'],
  decidedBy: 'worker',
  createdAt: time,
};
const git: RunGitState = {
  tenantId,
  crewRunId,
  baseBranch: 'main',
  baseSha: 'base-sha',
  integrationBranch: 'crew/run',
  integrationSha: 'integration-sha',
  updatedAt: time,
};
const attempt: TaskAttemptGitRecord = {
  tenantId,
  crewRunId,
  taskId,
  attempt: 0,
  baseSha: 'base-sha',
  reviewedSha: null,
  integratedSha: null,
  rescueRef: null,
  updatedAt: time,
};
const quota: QuotaWindowState = {
  provider: 'codex',
  state: 'paused_limit',
  utilizationPct: 99.5,
  resetsAt: later,
  reason: 'Subscription limit',
  updatedAt: time,
};

describe.each(backends)('%s Mission Control store storage', (_backend, make) => {
  let store: Store;
  beforeEach(() => {
    store = make();
  });
  afterEach(() => {
    store.close();
  });

  it('lists cloned decision records in timestamp and ID order within the tenant and run', () => {
    const inserted = {
      ...decision,
      id: 'same-time-b',
      alternativesRejected: [...decision.alternativesRejected],
    };
    store.insertTaskDecision({ ...decision, id: 'later', createdAt: later });
    store.insertTaskDecision(inserted);
    store.insertTaskDecision({
      ...decision,
      id: 'same-time-a',
      taskId: null,
      alternativesRejected: [],
    });
    store.insertTaskDecision({ ...decision, id: 'other-tenant', tenantId: 'other' });
    store.insertTaskDecision({ ...decision, id: 'other-run', crewRunId: 'another-run' });
    inserted.alternativesRejected.push('write-side mutation');
    const visible = store.listTaskDecisions(tenantId, crewRunId);
    expect(visible.map(({ id }) => id)).toEqual(['same-time-a', 'same-time-b', 'later']);
    expect(visible[0]).toMatchObject({ taskId: null, alternativesRejected: [] });
    expect(visible[1]).toEqual({ ...decision, id: 'same-time-b' });
    visible[1]!.alternativesRejected.push('read-side mutation');
    expect(store.listTaskDecisions(tenantId, crewRunId)[1]?.alternativesRejected).toEqual(
      decision.alternativesRejected,
    );
    expect(() => store.insertTaskDecision({ ...inserted, choice: 'A replacement' })).toThrow(
      'duplicate task decision',
    );
    expect(store.listTaskDecisions('missing', crewRunId)).toEqual([]);
  });

  it('appends batch task decisions atomically, filters by taskId, and round-trips Review.findings', () => {
    store.appendTaskDecisions(tenantId, [
      { ...decision, id: 'dec-1', taskId: 'task-a' },
      { ...decision, id: 'dec-2', taskId: 'task-b', createdAt: later },
    ]);
    store.appendTaskDecisions([{ ...decision, id: 'dec-3', taskId: 'task-a', createdAt: later }]);
    expect(store.listTaskDecisions(tenantId, crewRunId, 'task-a').map(({ id }) => id)).toEqual([
      'dec-1',
      'dec-3',
    ]);
    expect(store.listTaskDecisions(tenantId, crewRunId, 'task-b').map(({ id }) => id)).toEqual([
      'dec-2',
    ]);
    expect(() =>
      store.appendTaskDecisions(tenantId, [
        { ...decision, id: 'dec-4', taskId: 'task-a' },
        { ...decision, id: 'dec-1', taskId: 'task-a' },
      ]),
    ).toThrow('duplicate task decision');
    expect(store.listTaskDecisions(tenantId, crewRunId).map(({ id }) => id)).toEqual([
      'dec-1',
      'dec-2',
      'dec-3',
    ]);

    const finding: ReviewFinding = {
      id: 'f-1',
      severity: 'P2',
      filePath: 'src/app.ts',
      line: 42,
      inDiff: false,
      title: 'Out-of-diff cleanup',
      detail: 'Deferred to follow-up task',
      class: 'standard',
      disposition: 'deferred',
    };
    store.insertReview({
      id: 'rev-0',
      tenantId,
      crewRunId,
      taskId: 'task-a',
      attempt: 0,
      decision: 'NEEDS_WORK',
      feedback: 'legacy review without structured findings',
      createdAt: time,
    });
    store.insertReview({
      id: 'rev-1',
      tenantId,
      crewRunId,
      taskId: 'task-a',
      attempt: 1,
      decision: 'SHIP',
      feedback: 'scoped step-back round passed',
      findings: [finding],
      createdAt: later,
    });
    const reviews = store.listReviewsForTask('task-a');
    expect(reviews[0]?.findings).toBeUndefined();
    expect(reviews[1]?.findings).toEqual([finding]);
  });

  it('upserts and isolates run Git state, preserves omitted charter hashes, and clears explicit nulls', () => {
    store.upsertRunGitState(git);
    expect(store.getRunGitState(tenantId, crewRunId)).toEqual({ ...git, charterSha256: null });
    const pinned = { ...git, charterSha256: 'charter-hash' };
    store.upsertRunGitState(pinned);
    pinned.charterSha256 = 'external-change';
    const next = { ...git, integrationSha: 'updated-sha', updatedAt: later };
    store.upsertRunGitState(next);
    const retained = store.getRunGitState(tenantId, crewRunId)!;
    expect(retained).toEqual({ ...next, charterSha256: 'charter-hash' });
    retained.integrationSha = 'read-side mutation';
    expect(store.getRunGitState(tenantId, crewRunId)?.integrationSha).toBe(next.integrationSha);
    store.upsertRunGitState({ ...git, tenantId: 'other', charterSha256: 'other-charter' });
    store.upsertRunGitState({ ...git, crewRunId: 'another-run', charterSha256: 'another-charter' });
    store.upsertRunGitState({ ...next, charterSha256: null });
    expect(store.getRunGitState(tenantId, crewRunId)?.charterSha256).toBeNull();
    expect(store.getRunGitState('other', crewRunId)?.charterSha256).toBe('other-charter');
    expect(store.getRunGitState(tenantId, 'another-run')?.charterSha256).toBe('another-charter');
    expect(store.getRunGitState('other', 'another-run')).toBeUndefined();
  });

  it('keys Git evidence by tenant, run, task and attempt and returns ordered copies', () => {
    const first = { ...attempt, reviewedSha: 'reviewed', integratedSha: 'integrated' };
    store.upsertTaskAttemptGit({ ...attempt, taskId: 'z-task' });
    store.upsertTaskAttemptGit({ ...attempt, attempt: 2 });
    store.upsertTaskAttemptGit({ ...attempt, attempt: 11 });
    store.upsertTaskAttemptGit(attempt);
    store.upsertTaskAttemptGit(first);
    first.reviewedSha = 'external-change';
    store.upsertTaskAttemptGit({ ...attempt, tenantId: 'other', reviewedSha: 'other-reviewed' });
    store.upsertTaskAttemptGit({
      ...attempt,
      crewRunId: 'another-run',
      reviewedSha: 'another-reviewed',
    });
    const visible = store.listTaskAttemptGit(tenantId, crewRunId);
    expect(visible.map((item) => [item.taskId, item.attempt])).toEqual([
      ['task', 0],
      ['task', 2],
      ['task', 11],
      ['z-task', 0],
    ]);
    expect(visible[0]).toMatchObject({ reviewedSha: 'reviewed', integratedSha: 'integrated' });
    visible[0]!.integratedSha = 'discard';
    expect(store.getTaskAttemptGit(tenantId, crewRunId, taskId, 0)?.integratedSha).toBe(
      'integrated',
    );
    expect(store.getTaskAttemptGit(tenantId, crewRunId, taskId, 2)?.reviewedSha).toBeNull();
    expect(store.getTaskAttemptGit('other', crewRunId, taskId, 0)?.reviewedSha).toBe(
      'other-reviewed',
    );
    expect(store.getTaskAttemptGit(tenantId, 'another-run', taskId, 0)?.reviewedSha).toBe(
      'another-reviewed',
    );
    expect(store.getTaskAttemptGit(tenantId, crewRunId, taskId, 1)).toBeUndefined();
  });

  it('upserts quota states per provider and filters by tenant and optional node', () => {
    const stored = { ...quota };
    store.upsertSlotQuotaState(tenantId, 'node-a', stored);
    stored.utilizationPct = 0;
    store.upsertSlotQuotaState(tenantId, 'node-a', { ...quota, provider: 'bb' });
    store.upsertSlotQuotaState(tenantId, 'node-b', quota);
    store.upsertSlotQuotaState('other', 'node-a', quota);
    expect(
      store.listSlotQuotaStates(tenantId).map(({ nodeId, provider }) => [nodeId, provider]),
    ).toEqual([
      ['node-a', 'bb'],
      ['node-a', 'codex'],
      ['node-b', 'codex'],
    ]);
    const codex = store
      .listSlotQuotaStates(tenantId, 'node-a')
      .find(({ provider }) => provider === 'codex')!;
    expect(codex).toEqual({ tenantId, nodeId: 'node-a', ...quota });
    codex.reason = 'external-change';
    expect(store.listSlotQuotaStates(tenantId, 'node-a')[1]?.reason).toBe(quota.reason);
    store.upsertSlotQuotaState(tenantId, 'node-a', {
      ...quota,
      state: 'ok',
      utilizationPct: null,
      resetsAt: null,
      reason: null,
      updatedAt: later,
    });
    expect(store.listSlotQuotaStates(tenantId, 'node-a')[1]).toMatchObject({
      state: 'ok',
      utilizationPct: null,
      resetsAt: null,
      reason: null,
      updatedAt: later,
    });
    expect(store.listSlotQuotaStates('other', 'node-a')).toEqual([
      { tenantId: 'other', nodeId: 'node-a', ...quota },
    ]);
    expect(store.listSlotQuotaStates(tenantId, '')).toEqual([]);
  });

  it('rolls back all observability writes when a transaction fails', () => {
    expect(() =>
      store.transaction(() => {
        store.insertTaskDecision(decision);
        store.upsertRunGitState(git);
        store.upsertTaskAttemptGit(attempt);
        store.upsertSlotQuotaState(tenantId, 'node-a', quota);
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(store.listTaskDecisions(tenantId, crewRunId)).toEqual([]);
    expect(store.getRunGitState(tenantId, crewRunId)).toBeUndefined();
    expect(store.listTaskAttemptGit(tenantId, crewRunId)).toEqual([]);
    expect(store.listSlotQuotaStates(tenantId)).toEqual([]);
  });
});
