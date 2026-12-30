import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  computeCommittedSourceManifest,
  resolveCommittedTreeSha,
} from '../../src/adapters/candidate-preservation';
import { runGit } from '../../src/adapters/git-guards';
import { activeRecheckForTask } from '../../src/domain/factory-legacy-recovery';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { canonicalCrewPayload } from '../../src/store/store';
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

  async function cappedReview(
    decision: 'NEEDS_WORK' | 'MAJOR_RETHINK' = 'NEEDS_WORK',
    prepareOutcome?: (
      input: Awaited<ReturnType<CoordinationHarness['outcomeInput']>>,
    ) => Promise<void>,
  ) {
    const claimed = await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'work-0');
    expect(claimed.status).toBe(200);
    const work = claimed.body as unknown as Assignment;
    const outcomeInput = await h.outcomeInput(work);
    await prepareOutcome?.(outcomeInput);
    expect((await h.request('outcome', outcomeInput, tokens.contributor)).status).toBe(200);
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

  it.each(['checking', 'review_ready'] as const)(
    'allocates a fresh retry after capped NEEDS_WORK while a legacy recheck is %s',
    async (recheckState) => {
      const repoPath = join(h.root, (h.ids.a + '-attempt-0').replaceAll(':', '-'));
      let baseSha = '';
      let commitSha = '';
      await cappedReview('NEEDS_WORK', async (input) => {
        // Give the real outcome/review flow a source manifest backed by coordinator Git.
        await runGit(repoPath, ['init', '-b', 'main']);
        await runGit(repoPath, ['config', 'user.email', 'retry-test@example.com']);
        await runGit(repoPath, ['config', 'user.name', 'Retry Test']);
        await writeFile(join(repoPath, 'README.md'), 'base\n');
        await runGit(repoPath, ['add', 'README.md']);
        await runGit(repoPath, ['commit', '-m', 'base']);
        baseSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
        await runGit(repoPath, ['add', 'src/change.ts']);
        await runGit(repoPath, ['commit', '-m', 'candidate']);
        commitSha = (await runGit(repoPath, ['rev-parse', 'HEAD'])).stdout.trim();
        const manifest = canonicalCrewPayload(
          await computeCommittedSourceManifest(repoPath, '20', baseSha, commitSha),
        );
        const evidence = canonicalCrewPayload({
          ...JSON.parse(await readFile(join(repoPath, 'evidence.json'), 'utf8')),
          sourceDigest: hash(manifest),
        });
        await writeFile(join(repoPath, 'manifest.json'), manifest);
        await writeFile(join(repoPath, 'evidence.json'), evidence);
        input.sourceDigest = hash(manifest);
        input.evidenceDigest = hash(evidence);
        input.checks[0]!.evidenceDigest = input.evidenceDigest;
        input.artifacts[0]!.digest = input.sourceDigest;
        input.artifacts[1]!.digest = input.evidenceDigest;
      });

      const record = metadata();
      const coordination = record.coordination!;
      const producer = coordination.assignments.find((assignment) => assignment.kind === 'work')!;
      const outcome = coordination.outcomes[0]!;
      const priorReview = h.store.listReviewsForTask(h.ids.a)[0]!;
      const now = h.clock.now().toISOString();
      h.store.upsertRunGitState({
        tenantId: tenant,
        crewRunId: h.runId,
        baseBranch: 'main',
        baseSha,
        integrationBranch: 'integration/retry',
        integrationSha: baseSha,
        updatedAt: now,
      });
      h.store.upsertTaskAttemptGit({
        tenantId: tenant,
        crewRunId: h.runId,
        taskId: h.ids.a,
        attempt: 0,
        baseSha,
        reviewedSha: commitSha,
        integratedSha: null,
        rescueRef: null,
        updatedAt: now,
      });
      record.effectiveVerificationPolicy = {
        policyVersion: '1',
        policyDigest: hash('retry-policy'),
        rules: [],
        checks: {
          test: {
            profileVersion: 'v1',
            profileDigest: hash('retry-profile'),
            inputsDigest: hash('retry-inputs'),
            requiredCapabilities: ['typescript'],
          },
        },
        stageChecks: { work: [], review: ['test'], qa: [] },
      };
      h.store.putSharedRun(record);
      const shared = h.services.shared as unknown as {
        sharedRepoPaths: ReadonlyMap<string, string>;
      };
      shared.sharedRepoPaths = new Map([['owner/repo', repoPath]]);
      const bundleDirectory = join(h.root, 'verification-bundles');
      const artifactDirectory = join(h.root, 'verification-artifacts');
      await mkdir(bundleDirectory, { mode: 0o700 });
      await mkdir(artifactDirectory, { mode: 0o700 });
      operator = new FactoryOperatorService(h.services, {
        poolInvites: new PoolInvitesService({
          coordinatorUrl: 'http://127.0.0.1:0',
          binaryBaseUrl: 'http://127.0.0.1:0',
          clock: h.clock,
          store: h.store,
          bus: h.services.bus,
          wakeup: h.services.wakeup,
          shared: h.services.config.shared!,
          artifactDirectory,
          verificationBundleDirectory: bundleDirectory,
          verificationBundleRepoPath: () => repoPath,
          verifyGitHubIdentity: async () => null,
        }),
      });
      expect(
        await operator.execute(
          'factory_verification_recheck',
          tokens.operator,
          {
            requestId: 'legacy-recheck',
            dryRun: false,
            confirmVerificationOnly: true,
            scopeId: record.scopeId,
            runId: h.runId,
            taskId: h.ids.a,
            expectedRevision: h.store.getCrewRevision(tenant, h.runId),
            expectedTaskAttempt: 1,
            sourceAttempt: 0,
            priorReviewId: priorReview.id,
            originalProducerMemberId: producer.memberId,
            originalProducerUserId: producer.userId,
            baseSha,
            commitSha,
            treeSha: await resolveCommittedTreeSha(repoPath, commitSha),
            sourceDigest: outcome.sourceDigest,
            checksDigest: outcome.checksDigest,
            policyDigest: record.effectiveVerificationPolicy.policyDigest,
          },
          'legacy-recheck',
        ),
      ).toMatchObject({ outcome: 'scheduled' });
      const scheduled = metadata();
      const recheck = scheduled.coordination!.legacyVerificationRechecks![0]!;
      expect(recheck).toMatchObject({ state: 'checking', sourceAttempt: 0, currentTaskAttempt: 1 });
      // Both active phases own N+1, including before any reviewer has claimed it.
      recheck.state = recheckState;
      h.store.putSharedRun(scheduled);
      expect(activeRecheckForTask(metadata(), task())).toEqual(recheck);
      expect(task()).toMatchObject({ state: 'needs_human', attempt: 1 });
      expect(scheduled.coordination!.assignments.some((entry) => entry.attempt === 1)).toBe(false);
      expect(scheduled.coordination!.outcomes.some((entry) => entry.attempt === 1)).toBe(false);
      expect(h.store.getTaskAttemptGit(tenant, h.runId, h.ids.a, 1)).toBeUndefined();

      const guidance = 'Implement the changed-source correction';
      expect(
        await Promise.allSettled([retry(guidance), retry(guidance, 'retry-race')]),
      ).toMatchObject([
        { status: 'fulfilled', value: { state: 'ready', attempt: 2, guidance } },
        { status: 'rejected', reason: { code: 'CONFLICT' } },
      ]);
      expect(activeRecheckForTask(metadata(), task())).toBeUndefined();
      expect(metadata().coordination!.legacyVerificationRechecks).toEqual([recheck]);
      expect(metadata().taskLabels[h.ids.a]!.retryGuidance).toEqual({ attempt: 2, text: guidance });
      const offers = await h.inbox('a', 'worker');
      expect(offers).toHaveLength(1);
      expect(offers[0]).toMatchObject({ taskId: h.ids.a, attempt: 2 });
      await control('pause');
      await control('resume');
      const replacements = await h.inbox('a', 'worker');
      expect(replacements).toHaveLength(1);
      expect(replacements[0]).toMatchObject({ taskId: h.ids.a, attempt: 2 });
      expect(replacements[0]!.messageId).not.toBe(offers[0]!.messageId);
      const claimInput = h.claimInput('a', replacements[0]!, 'work-2');
      const claimed = await h.request('claim', claimInput, tokens.contributor);
      expect(claimed.status).toBe(200);
      expect(claimed.body.context).toContain(guidance);
      expect(await h.request('claim', claimInput, tokens.contributor)).toEqual(claimed);
      expect(
        metadata().coordination!.assignments.filter((entry) => entry.attempt === 2),
      ).toHaveLength(1);
      await expect(retry(guidance, 'retry-again')).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(h.store.listReviewsForTask(h.ids.a)).toEqual([priorReview]);
      expect(h.store.getCrewRun(tenant, h.runId)!.config.reviewIterationCap).toBe(1);
    },
  );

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
