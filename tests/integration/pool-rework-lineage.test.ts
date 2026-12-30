import Database from 'better-sqlite3';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it } from 'vitest';
import { poolInviteContract } from '../../src/contracts/runner-pool';
import type { SharedOutcomeRecord } from '../../src/domain/shared';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { coordinationHarness, type Assignment } from '../helpers/shared-026.coordination';
import { hash, tenant, tokens } from '../helpers/shared-026';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const baseSha = 'a'.repeat(40);
const reviewedSha = 'b'.repeat(40);
const noSource = { previousAttempt: null, previousReviewedSha: null, previousEvidence: null };

async function fixture(kind: 'memory' | 'sqlite') {
  const h = await coordinationHarness(kind, false, { inProcess: true });
  cleanup.push(h.close);
  const database = kind === 'sqlite' ? new Database(h.dbPath) : undefined;
  const store = database ? new SqliteStore(h.dbPath, () => database) : h.store;
  if (database) cleanup.push(() => store.close());
  const options = {
    coordinatorUrl: 'https://coordinator.example',
    binaryBaseUrl: 'https://artifacts.example/releases',
    verifyGitHubIdentity: async () => null,
    shared: h.shared,
    clock: h.clock,
    store,
    database,
  };
  let pool = new PoolInvitesService(options);
  const invite = (await h.inbox('a', 'worker')).find(({ taskId }) => taskId === h.ids.a)!;
  const claimed = await h.claim('a', invite, 'lineage-claim');
  expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
  const work = claimed.body as unknown as Assignment;
  const original = store
    .getSharedRun(tenant, h.runId)!
    .coordination!.assignments.find(({ assignmentId }) => assignmentId === work.assignmentId)!;
  store.upsertRunGitState({
    tenantId: tenant,
    crewRunId: h.runId,
    baseBranch: 'main',
    baseSha,
    integrationBranch: `postbox/run-${h.runId}`,
    integrationSha: baseSha,
    updatedAt: h.clock.now().toISOString(),
  });
  const input = {
    scopeId: 'scope',
    runId: h.runId,
    sessionId: work.sessionId,
    generation: work.generation,
    taskId: h.ids.a,
    assignmentId: work.assignmentId,
    processInstanceId: work.processInstanceId,
    token: work.token,
  };
  function selectAttempt(attempt: number) {
    const metadata = store.getSharedRun(tenant, h.runId)!;
    const coordination = metadata.coordination!;
    for (const assignment of coordination.assignments) assignment.state = 'completed';
    const assignmentId = `${work.assignmentId}-attempt-${attempt}`;
    coordination.assignments.push({ ...original, assignmentId, attempt });
    const invitation = coordination.invitations.find(
      ({ messageId }) => messageId === original.invitationMessageId,
    )!;
    Object.assign(invitation, { assignmentId, attempt, state: 'claimed' });
    const task = store.getTask(tenant, h.ids.a)!;
    store.updateTask({ ...task, attempt, state: 'claimed', claimedBy: work.memberId });
    store.putSharedRun(metadata);
    return { ...input, assignmentId, attempt };
  }
  async function source(attempt = 0, sha = reviewedSha, record = true) {
    const active = selectAttempt(attempt);
    const outcomeInput = await h.outcomeInput({ ...work, ...active }, `lineage-${attempt}`);
    if (record) {
      await pool.gitState(tokens.contributor, {
        ...active,
        action: 'record_attempt',
        baseSha,
        reviewedSha: sha,
        sourceDigest: outcomeInput.sourceDigest,
      });
    } else {
      store.upsertTaskAttemptGit({
        tenantId: tenant,
        crewRunId: h.runId,
        taskId: h.ids.a,
        attempt,
        baseSha,
        reviewedSha: sha,
        integratedSha: null,
        rescueRef: null,
        updatedAt: h.clock.now().toISOString(),
      });
    }
    const outcome: SharedOutcomeRecord = {
      taskId: h.ids.a,
      attempt,
      assignmentId: active.assignmentId,
      outcome: 'completed',
      sourceDigest: outcomeInput.sourceDigest,
      evidenceDigest: outcomeInput.evidenceDigest,
      checks: [{ name: 'test', status: 'pass', evidenceDigest: outcomeInput.evidenceDigest }],
      checksDigest: hash(`checks-${attempt}`),
      artifacts: outcomeInput.artifacts as SharedOutcomeRecord['artifacts'],
      completedAt: h.clock.now().toISOString(),
    };
    const metadata = store.getSharedRun(tenant, h.runId)!;
    metadata.coordination!.outcomes.push(outcome);
    store.putSharedRun(metadata);
    return outcome;
  }
  const mutateOutcome = (mutate: (outcome: SharedOutcomeRecord) => void) => {
    const metadata = store.getSharedRun(tenant, h.runId)!;
    mutate(metadata.coordination!.outcomes[0]!);
    store.putSharedRun(metadata);
  };
  async function publicationSource(retire = true, attempt = 0) {
    const active = attempt === 0 ? work : { ...work, ...selectAttempt(attempt) };
    const outcome = await h.outcomeInput(active, `publication-lineage-outcome-${attempt}`);
    const finished = await h.request('outcome', outcome, tokens.contributor);
    expect(finished.status, JSON.stringify(finished.body)).toBe(200);
    const invitation = (await h.inbox('b', 'reviewer')).find(({ taskId }) => taskId === h.ids.a)!;
    const claimed = await h.claim('b', invitation, 'publication-lineage-review');
    expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    const review = claimed.body as unknown as Assignment;
    expect(review.assignmentId).not.toBe(work.assignmentId);
    await pool.publication(tokens.other, {
      scopeId: 'scope',
      runId: h.runId,
      sessionId: review.sessionId,
      generation: review.generation,
      taskId: h.ids.a,
      attempt: review.attempt,
      assignmentId: review.assignmentId,
      processInstanceId: review.processInstanceId,
      token: review.token,
      action: 'intent',
      sourceDigest: outcome.sourceDigest,
      baseSha,
      reviewedSha,
    });
    if (retire) {
      const verdict = await h.reviewInput(review, 'NEEDS_WORK', 'publication-lineage-needs-work');
      const reviewed = await h.request('review', verdict, tokens.other);
      expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
      pool.retireReviewedPublication(verdict);
      expect(store.getTask(tenant, h.ids.a)).toMatchObject({
        attempt: attempt + 1,
        state: 'ready',
      });
    }
    expect(store.getTaskAttemptGit(tenant, h.runId, h.ids.a, attempt)).toMatchObject({
      baseSha,
      reviewedSha,
    });
    if (database) {
      expect(
        database
          .prepare('SELECT * FROM pool_attempt_source WHERE task_id = ? AND attempt = ?')
          .all(h.ids.a, attempt),
      ).toEqual([]);
      expect(
        database
          .prepare(
            'SELECT assignment_id, state FROM pool_publication_intent WHERE task_id = ? AND attempt = ?',
          )
          .get(h.ids.a, attempt),
      ).toEqual({ assignment_id: review.assignmentId, state: retire ? 'retired' : 'intent' });
    }
    return { outcome, review };
  }
  return {
    h,
    store,
    source,
    publicationSource,
    mutateOutcome,
    selectAttempt,
    reopen() {
      pool = new PoolInvitesService(options);
    },
    get: (active: ReturnType<typeof selectAttempt>, override: object = {}) =>
      pool.gitState(tokens.contributor, { ...active, action: 'get_rework', ...override }),
  };
}

for (const kind of ['memory', 'sqlite'] as const) {
  describe(`coordinator rework lineage (${kind})`, () => {
    it('returns a matching reviewed source across empty intervening attempts', async () => {
      const f = await fixture(kind);
      const outcome = await f.source();
      const active = f.selectAttempt(3);
      if (kind === 'sqlite') f.reopen();
      const result = await f.get(active);
      expect(result).toMatchObject({
        previousAttempt: 0,
        previousReviewedSha: reviewedSha,
        previousEvidence: { sourceDigest: outcome.sourceDigest, artifacts: outcome.artifacts },
      });
      expect(Value.Check(poolInviteContract.gitState.outputSchema, result)).toBe(true);
    });
    it('selects the latest matching earlier source rather than metadata insertion order', async () => {
      const f = await fixture(kind);
      const laterSha = 'c'.repeat(40);
      const latest = await f.source(2, laterSha);
      await f.source(0);
      expect(await f.get(f.selectAttempt(5))).toMatchObject({
        previousAttempt: 2,
        previousReviewedSha: laterSha,
        previousEvidence: { sourceDigest: latest.sourceDigest },
      });
    });
    it.each(['missing', 'sourceDigest', 'assignmentId'] as const)(
      'skips a newer source with a %s binding across empty attempts',
      async (binding) => {
        const f = await fixture(kind);
        const earlier = await f.source(0);
        const newer = await f.source(2, 'c'.repeat(40), binding !== 'missing');
        const metadata = f.store.getSharedRun(tenant, f.h.runId)!;
        const outcome = metadata.coordination!.outcomes.find(({ attempt }) => attempt === 2)!;
        const producer = metadata.coordination!.assignments.find(
          ({ assignmentId }) => assignmentId === newer.assignmentId,
        )!;
        if (binding === 'sourceDigest') {
          outcome.sourceDigest = hash('newer-unbound-source');
          outcome.artifacts.find(({ kind }) => kind === 'source')!.digest = outcome.sourceDigest;
          producer.sourceDigest = outcome.sourceDigest;
        } else if (binding === 'assignmentId') {
          outcome.assignmentId = `${newer.assignmentId}-unbound`;
          producer.assignmentId = outcome.assignmentId;
        }
        f.store.putSharedRun(metadata);
        const active = f.selectAttempt(4);
        if (kind === 'sqlite') f.reopen();
        expect(await f.get(active)).toMatchObject({
          previousAttempt: 0,
          previousReviewedSha: reviewedSha,
          previousEvidence: { sourceDigest: earlier.sourceDigest, artifacts: earlier.artifacts },
        });
      },
    );
    it.each(['sourceDigest', 'checksDigest', 'assignmentId'] as const)(
      'skips a newer publication with a mismatched reviewer %s binding',
      async (field) => {
        const f = await fixture(kind);
        const earlier = await f.source(0);
        const { review } = await f.publicationSource(false, 2);
        const active = f.selectAttempt(4);
        const metadata = f.store.getSharedRun(tenant, f.h.runId)!;
        const reviewer = metadata.coordination!.assignments.find(
          ({ assignmentId }) => assignmentId === review.assignmentId,
        )!;
        reviewer[field] = field === 'assignmentId' ? 'unbound-reviewer' : hash('unbound-review');
        f.store.putSharedRun(metadata);
        if (kind === 'sqlite') f.reopen();
        expect(await f.get(active)).toMatchObject({
          previousAttempt: 0,
          previousReviewedSha: reviewedSha,
          previousEvidence: { sourceDigest: earlier.sourceDigest, artifacts: earlier.artifacts },
        });
      },
    );
    it('recovers a retired publication across empty attempts without record_attempt', async () => {
      const f = await fixture(kind);
      const { outcome } = await f.publicationSource();
      const active = f.selectAttempt(3);
      if (kind === 'sqlite') f.reopen();
      const result = await f.get(active);
      expect(result).toMatchObject({
        previousAttempt: 0,
        previousReviewedSha: reviewedSha,
        previousEvidence: { sourceDigest: outcome.sourceDigest, artifacts: outcome.artifacts },
      });
      expect(Value.Check(poolInviteContract.gitState.outputSchema, result)).toBe(true);
    });
    it('recovers a retained publication intent after review lease loss without a verdict', async () => {
      const f = await fixture(kind);
      const { outcome, review } = await f.publicationSource(false);
      const active = f.selectAttempt(3);
      const metadata = f.store.getSharedRun(tenant, f.h.runId)!;
      const reviewer = metadata.coordination!.assignments.find(
        ({ assignmentId }) => assignmentId === review.assignmentId,
      )!;
      reviewer.state = 'fenced';
      reviewer.leaseExpiresAt = new Date(f.h.clock.now().getTime() - 1_000).toISOString();
      f.store.putSharedRun(metadata);
      expect(metadata.coordination!.reviewBindings).toEqual([]);
      if (kind === 'sqlite') f.reopen();
      expect(await f.get(active)).toMatchObject({
        previousAttempt: 0,
        previousReviewedSha: reviewedSha,
        previousEvidence: { sourceDigest: outcome.sourceDigest, artifacts: outcome.artifacts },
      });
    });
    it.each([
      'kind',
      'scopeId',
      'runId',
      'taskId',
      'attempt',
      'sourceDigest',
      'checksDigest',
    ] as const)('rejects a publication whose review assignment has unrelated %s', async (field) => {
      const f = await fixture(kind);
      const { review } = await f.publicationSource();
      const active = f.selectAttempt(3);
      const metadata = f.store.getSharedRun(tenant, f.h.runId)!;
      const reviewer = metadata.coordination!.assignments.find(
        ({ assignmentId }) => assignmentId === review.assignmentId,
      )!;
      if (field === 'attempt') reviewer.attempt = 2;
      else if (field === 'kind') reviewer.kind = 'work';
      else reviewer[field] = field.endsWith('Digest') ? hash('unrelated-source') : 'unrelated';
      f.store.putSharedRun(metadata);
      expect(await f.get(active)).toMatchObject(noSource);
    });
    it('returns no evidence when there is no prior source', async () => {
      const f = await fixture(kind);
      expect(await f.get(f.selectAttempt(3))).toMatchObject(noSource);
    });
    it('does not accept an unbound Git row as reviewed source evidence', async () => {
      const f = await fixture(kind);
      await f.source(0, reviewedSha, false);
      expect(await f.get(f.selectAttempt(3))).toMatchObject(noSource);
    });
    it.each<[string, (outcome: SharedOutcomeRecord) => void]>([
      ['missing source digest', (outcome: SharedOutcomeRecord) => delete outcome.sourceDigest],
      [
        'mismatched source digest',
        (outcome: SharedOutcomeRecord) => (outcome.sourceDigest = hash('wrong-source')),
      ],
      [
        'mismatched producer',
        (outcome: SharedOutcomeRecord) => (outcome.assignmentId = 'unrelated-producer'),
      ],
      ['failed outcome', (outcome: SharedOutcomeRecord) => (outcome.outcome = 'failed')],
      [
        'mismatched evidence digest',
        (outcome: SharedOutcomeRecord) => (outcome.evidenceDigest = hash('wrong-evidence')),
      ],
      [
        'missing check evidence',
        (outcome: SharedOutcomeRecord) =>
          (outcome.checks[0]!.evidenceDigest = hash('missing-check-evidence')),
      ],
      [
        'mismatched source artifact',
        (outcome: SharedOutcomeRecord) => (outcome.artifacts[0]!.digest = hash('wrong-artifact')),
      ],
      ['empty artifact URI', (outcome: SharedOutcomeRecord) => (outcome.artifacts[0]!.uri = '')],
      [
        'ambiguous source artifacts',
        (outcome: SharedOutcomeRecord) => outcome.artifacts.push({ ...outcome.artifacts[0]! }),
      ],
      ['unrelated task', (outcome: SharedOutcomeRecord) => (outcome.taskId = 'unrelated-task')],
      ['future outcome', (outcome: SharedOutcomeRecord) => (outcome.attempt = 8)],
      [
        'missing source artifact',
        (outcome: SharedOutcomeRecord) =>
          (outcome.artifacts = outcome.artifacts.filter(({ kind }) => kind !== 'source')),
      ],
      [
        'missing evidence artifact',
        (outcome: SharedOutcomeRecord) =>
          (outcome.artifacts = outcome.artifacts.filter(({ kind }) => kind !== 'evidence')),
      ],
      [
        'unshared artifacts',
        (outcome: SharedOutcomeRecord) => {
          for (const artifact of outcome.artifacts) artifact.shareWithTaskIds = ['unrelated-task'];
        },
      ],
    ])('rejects %s', async (_label, mutate) => {
      const f = await fixture(kind);
      await f.source();
      f.mutateOutcome(mutate);
      expect(await f.get(f.selectAttempt(3))).toMatchObject(noSource);
    });
    it.each(['runId', 'scopeId', 'taskId', 'attempt'] as const)(
      'rejects a producer with unrelated %s',
      async (field) => {
        const f = await fixture(kind);
        const outcome = await f.source();
        const active = f.selectAttempt(3);
        const metadata = f.store.getSharedRun(tenant, f.h.runId)!;
        const producer = metadata.coordination!.assignments.find(
          ({ assignmentId }) => assignmentId === outcome.assignmentId,
        )!;
        if (field === 'attempt') producer.attempt = 2;
        else producer[field] = 'unrelated';
        f.store.putSharedRun(metadata);
        expect(await f.get(active)).toMatchObject(noSource);
      },
    );
    it('requires a retained matching completed outcome', async () => {
      const f = await fixture(kind);
      await f.source();
      const active = f.selectAttempt(3);
      const metadata = f.store.getSharedRun(tenant, f.h.runId)!;
      metadata.coordination!.outcomes = [];
      f.store.putSharedRun(metadata);
      expect(await f.get(active)).toMatchObject(noSource);
    });
    it('requires a retained reviewed SHA', async () => {
      const f = await fixture(kind);
      await f.source();
      const active = f.selectAttempt(3);
      const git = f.store.getTaskAttemptGit(tenant, f.h.runId, f.h.ids.a, 0)!;
      f.store.upsertTaskAttemptGit({ ...git, reviewedSha: null });
      expect(await f.get(active)).toMatchObject(noSource);
    });
    it('skips an incomplete newer attempt when an earlier source remains valid', async () => {
      const f = await fixture(kind);
      await f.source(2, 'c'.repeat(40));
      f.mutateOutcome((outcome) => {
        outcome.artifacts = [];
      });
      const earlier = await f.source(0);
      expect(await f.get(f.selectAttempt(5))).toMatchObject({
        previousAttempt: 0,
        previousReviewedSha: reviewedSha,
        previousEvidence: { sourceDigest: earlier.sourceDigest },
      });
    });
    it('keeps the active assignment identity mandatory for nonadjacent rework', async () => {
      const f = await fixture(kind);
      await f.source();
      const active = f.selectAttempt(3);
      for (const override of [
        { assignmentId: 'unrelated-assignment' },
        { attempt: 2 },
        { taskId: f.h.ids.b },
        { generation: active.generation + 1 },
      ]) {
        await expect(f.get(active, override)).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
      }
    });
  });
}
