import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { envelope, hash, tenant, tokens } from '../helpers/shared-026';
import {
  coordinationHarness,
  type Assignment,
  type CoordinationHarness,
} from '../helpers/shared-026.coordination';

describe.each(['memory', 'sqlite'] as const)('%s factory operator task retry', (kind) => {
  let h: CoordinationHarness;
  let operator: FactoryOperatorService;

  beforeEach(async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    operator = new FactoryOperatorService(h.services);
    const run = h.store.getCrewRun(tenant, h.runId)!;
    h.store.updateCrewRun({ ...run, config: { ...run.config, reviewIterationCap: 1 } });
  });
  afterEach(async () => h?.close());

  const task = () => h.store.getTask(tenant, h.ids.a)!;
  const metadata = () => h.store.getSharedRun(tenant, h.runId)!;
  const retry = (guidance = 'Address the review findings', correlation = 'retry') =>
    operator.execute(
      'factory_task_retry',
      tokens.operator,
      { runId: h.runId, taskId: h.ids.a, guidance },
      correlation,
    );
  const control = (action: 'pause' | 'resume') =>
    operator.execute('factory_run_control', tokens.operator, { runId: h.runId, action }, action);

  async function cappedReview(decision: 'NEEDS_WORK' | 'MAJOR_RETHINK' = 'NEEDS_WORK') {
    const claimed = await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'work-0');
    expect(claimed.status).toBe(200);
    const work = claimed.body as unknown as Assignment;
    expect(
      (await h.request('outcome', await h.outcomeInput(work), tokens.contributor)).status,
    ).toBe(200);
    const reviewClaim = await h.claim('b', (await h.inbox('b', 'reviewer'))[0]!, 'review-0');
    expect(reviewClaim.status).toBe(200);
    const review = reviewClaim.body as unknown as Assignment;
    expect(
      (await h.request('review', await h.reviewInput(review, decision), tokens.other)).status,
    ).toBe(200);
    expect(task()).toMatchObject({ attempt: 1, state: 'needs_human', claimedBy: null });
    expect(h.store.listReviewsForTask(h.ids.a)).toMatchObject([{ attempt: 0, decision }]);
    expect(metadata().coordination!.reviewBindings).toMatchObject([
      { taskId: h.ids.a, attempt: 0, assignmentId: review.assignmentId },
    ]);
    expect(await h.inbox('a', 'worker')).toEqual([]);
  }

  it('reuses capped NEEDS_WORK reservation and keeps guidance through invitation replacement', async () => {
    await cappedReview();
    const reviews = h.store.listReviewsForTask(h.ids.a);
    const guidance = 'Fix the failing boundary case';
    const retries = await Promise.allSettled([retry(guidance), retry(guidance, 'retry-race')]);
    expect(retries).toMatchObject([
      { status: 'fulfilled', value: { state: 'ready', attempt: 1, guidance } },
      { status: 'rejected', reason: { code: 'CONFLICT' } },
    ]);
    expect(task()).toMatchObject({ state: 'ready', attempt: 1 });
    expect(metadata().taskLabels[h.ids.a]!.retryGuidance).toEqual({ attempt: 1, text: guidance });
    await expect(retry(guidance, 'retry-again')).rejects.toMatchObject({ code: 'CONFLICT' });
    const offers = await h.inbox('a', 'worker');
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ taskId: h.ids.a, attempt: 1 });
    expect(offers[0]).toHaveProperty('summary', expect.stringContaining(guidance));

    await control('pause');
    expect(await h.inbox('a', 'worker')).toEqual([]);
    await control('resume');
    await control('resume');
    const replacements = await h.inbox('a', 'worker');
    expect(replacements).toHaveLength(1);
    expect(replacements[0]).toMatchObject({ taskId: h.ids.a, attempt: 1 });
    expect(replacements[0]!.messageId).not.toBe(offers[0]!.messageId);
    expect(metadata().taskLabels[h.ids.a]!.retryGuidance).toEqual({ attempt: 1, text: guidance });
    expect((await h.claim('a', offers[0]!, 'retired-work-1')).status).not.toBe(200);

    const claimInput = h.claimInput('a', replacements[0]!, 'work-1');
    const claimed = await h.request('claim', claimInput, tokens.contributor);
    expect(claimed.status).toBe(200);
    expect(claimed.body).toMatchObject({ attempt: 1 });
    expect(claimed.body.context).toContain(guidance);
    expect(await h.request('claim', claimInput, tokens.contributor)).toEqual(claimed);
    expect(
      metadata().coordination!.assignments.filter((a) => a.taskId === h.ids.a && a.attempt === 1),
    ).toHaveLength(1);
    expect(h.store.listReviewsForTask(h.ids.a)).toEqual(reviews);
    expect(h.store.getCrewRun(tenant, h.runId)!.config.reviewIterationCap).toBe(1);
  });

  it('increments again after the reused attempt actually fails', async () => {
    await cappedReview();
    await retry();
    const claimed = await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'work-1');
    expect(claimed.status).toBe(200);
    const work = claimed.body as unknown as Assignment;
    const failed = await h.request(
      'outcome',
      {
        ...envelope('failed-work-1'),
        runId: h.runId,
        sessionId: work.sessionId,
        generation: work.generation,
        taskId: work.taskId,
        assignmentId: work.assignmentId,
        attempt: work.attempt,
        token: work.token,
        processInstanceId: work.processInstanceId,
        outcome: 'failed',
        evidenceDigest: hash('worker failed'),
        note: 'Worker failed before producing a correction',
      },
      tokens.contributor,
    );
    expect(failed.status).toBe(200);
    expect(task()).toMatchObject({ state: 'failed', attempt: 1 });
    const guidance = 'Retry after the runner fix';
    expect(await retry(guidance, 'retry-failed')).toMatchObject({ state: 'ready', attempt: 2 });
    await expect(retry(guidance, 'retry-failed-again')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(metadata().taskLabels[h.ids.a]!.retryGuidance).toEqual({ attempt: 2, text: guidance });
    const offers = await h.inbox('a', 'worker');
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ taskId: h.ids.a, attempt: 2 });
    const next = await h.claim('a', offers[0]!, 'work-2');
    expect(next.status).toBe(200);
    expect(next.body.context).toContain(guidance);
    expect(next.body.context).toContain('NEEDS_WORK review from attempt 0');
  });

  it('reuses a bound MAJOR_RETHINK reservation below the review cap', async () => {
    const run = h.store.getCrewRun(tenant, h.runId)!;
    h.store.updateCrewRun({ ...run, config: { ...run.config, reviewIterationCap: 3 } });
    await cappedReview('MAJOR_RETHINK');
    expect(await retry()).toMatchObject({ state: 'ready', attempt: 1 });
    expect(h.store.getCrewRun(tenant, h.runId)!.config.reviewIterationCap).toBe(3);
  });

  it.each(['missing', 'reviewId', 'taskId', 'attempt'] as const)(
    'increments when the reservation binding is %s',
    async (field) => {
      await cappedReview();
      const record = metadata();
      const binding = record.coordination!.reviewBindings[0]!;
      if (field === 'missing') record.coordination!.reviewBindings = [];
      else if (field === 'attempt') binding.attempt = 1;
      else binding[field] = 'unrelated';
      h.store.putSharedRun(record);
      expect(await retry()).toMatchObject({ state: 'ready', attempt: 2 });
    },
  );

  it.each(['fenced work assignment', 'review assignment', 'outcome', 'Git record'] as const)(
    'increments when a %s has consumed the reserved attempt',
    async (consumedBy) => {
      await cappedReview();
      const record = metadata();
      const coordination = record.coordination!;
      if (consumedBy === 'Git record') {
        h.store.upsertTaskAttemptGit({
          tenantId: tenant,
          crewRunId: h.runId,
          taskId: h.ids.a,
          attempt: 1,
          baseSha: 'a'.repeat(40),
          reviewedSha: null,
          integratedSha: null,
          rescueRef: null,
          updatedAt: h.clock.now().toISOString(),
        });
      } else if (consumedBy === 'outcome') {
        coordination.outcomes.push({
          ...coordination.outcomes[0]!,
          attempt: 1,
          assignmentId: 'consumed-attempt',
          outcome: 'failed',
        });
      } else {
        coordination.assignments.push({
          ...coordination.assignments[0]!,
          assignmentId: 'consumed-attempt',
          attempt: 1,
          kind: consumedBy === 'review assignment' ? 'review' : 'work',
          state: consumedBy === 'review assignment' ? 'reviewed' : 'fenced',
        });
      }
      h.store.putSharedRun(record);
      expect(await retry()).toMatchObject({ state: 'ready', attempt: 2 });
    },
  );

  it('defers the reserved attempt and guidance during a manual pause', async () => {
    await cappedReview();
    await control('pause');
    const guidance = 'Keep this through the pause';
    expect(await retry(guidance)).toMatchObject({ state: 'ready', attempt: 1 });
    expect(h.store.getCrewRun(tenant, h.runId)).toMatchObject({
      state: 'paused',
      summary: { manualPause: true, retryGuidance: { [h.ids.a]: { attempt: 1, guidance } } },
    });
    expect(await h.inbox('a', 'worker')).toEqual([]);
    await expect(retry()).rejects.toMatchObject({ code: 'CONFLICT' });
    await control('resume');
    await control('resume');
    const offers = await h.inbox('a', 'worker');
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({ taskId: h.ids.a, attempt: 1 });
    expect(offers[0]).toHaveProperty('summary', expect.stringContaining(guidance));
    expect(h.store.getCrewRun(tenant, h.runId)!.summary?.retryGuidance).toBeUndefined();
  });

  it('retains the reserved attempt while dependencies are not ready', async () => {
    await cappedReview();
    const dependencyId = h.publishFixtureWork('prerequisite');
    h.store.updateTask({ ...task(), dependsOn: [dependencyId] });
    expect(await retry()).toMatchObject({ state: 'blocked', attempt: 1 });
    expect(metadata().taskLabels[h.ids.a]!.retryGuidance).toEqual({
      attempt: 1,
      text: 'Address the review findings',
    });
    await expect(retry()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await h.inbox('a', 'worker')).filter((offer) => offer.taskId === h.ids.a)).toEqual([]);
    expect(
      metadata().coordination!.invitations.filter(
        (offer) => offer.taskId === h.ids.a && offer.state === 'active',
      ),
    ).toEqual([]);
  });

  it('refuses retry without consuming the reservation while clarification is open', async () => {
    await cappedReview();
    const record = metadata();
    record.questions = [
      {
        questionId: 'open-question',
        runId: h.runId,
        taskId: h.ids.a,
        githubIssueNumber: 1,
        question: 'Which boundary should the correction preserve?',
        reasonCategory: 'architecture_or_schema_boundary',
        impactedBoundary: 'Correction boundary',
        askedAt: h.clock.now().toISOString(),
        status: 'open',
      },
    ];
    h.store.putSharedRun(record);
    await expect(retry()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(task()).toMatchObject({ state: 'needs_human', attempt: 1 });
    expect(await h.inbox('a', 'worker')).toEqual([]);
    record.questions[0]!.status = 'answered';
    h.store.putSharedRun(record);
    expect(await retry()).toMatchObject({ state: 'ready', attempt: 1 });
  });
});
