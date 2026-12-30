import { afterEach, describe, expect, it } from 'vitest';
import {
  coordinationHarness,
  renewal,
  type CoordinationHarness,
  type Assignment,
} from '../helpers/shared-026.coordination';
import { tokens, envelope, tenant, hash } from '../helpers/shared-026';
async function plannedPlanner(h: CoordinationHarness) {
  const planner = (await h.claim('a', (await h.inbox('a', 'planner'))[0]!, 'planner'))
    .body as unknown as Assignment;
  const run = h.store.getSharedRun(tenant, h.runId)!;
  run.projection = {
    parentIssueNumber: 30,
    tasks: {},
    intents: [
      {
        key: 'dashboard',
        kind: 'dashboard',
        marker: '<!-- postbox -->',
        state: 'confirmed',
        generation: 0,
        retries: 0,
        desiredRevision: 0,
        payloadHash: hash('dashboard'),
      },
    ],
  };
  h.store.putSharedRun(run);
  const planned = await h.request(
    'plan',
    {
      ...envelope('plan-commit'),
      runId: h.runId,
      expectedRevision: 0,
      sessionId: planner.sessionId,
      generation: planner.generation,
      assignmentId: planner.assignmentId,
      token: planner.token,
      processInstanceId: planner.processInstanceId,
      planningAttempt: planner.planningAttempt,
      designReviewReceiptId: planner.designAuthorization!.receiptId,
      designManifestDigest: planner.designAuthorization!.manifestDigest,
      expectedDesignRegistryRevision: planner.designAuthorization!.registryRevision,
      tasks: [
        {
          key: 'a',
          title: 'Task A',
          description: 'Do A',
          role: 'worker',
          dependsOn: [],
          capabilities: ['typescript'],
          reviewCapabilities: ['typescript'],
          substantial: true,
          integration: false,
        },
      ],
    },
    tokens.contributor,
  );
  expect(planned.status).toBe(200);
  return planner;
}

async function heartbeatHosts(h: CoordinationHarness, requestId: string) {
  for (const [session, token] of [
    [h.a, tokens.contributor],
    [h.b, tokens.other],
  ] as const) {
    expect(
      (
        await h.request(
          'heartbeat',
          {
            ...envelope(requestId + '-' + session.sessionId),
            scopeId: 'scope',
            sessionId: session.sessionId,
            generation: session.generation,
            activity: 'supervising',
          },
          token,
        )
      ).status,
    ).toBe(200);
  }
}

let h: CoordinationHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});
describe.each(['memory', 'sqlite'] as const)('%s per-process leases', (kind) => {
  it.each([false, true])(
    'renews %s planning/work through multiple lease periods without heartbeat or replay authority',
    async (planning) => {
      h = await coordinationHarness(kind, planning, { inProcess: true });
      const role = planning ? 'planner' : 'worker';
      const assignment = (await h.claim('a', (await h.inbox('a', role))[0]!, role))
        .body as unknown as Assignment;
      expect(assignment.token).toHaveLength(43);
      const continuous = assignment.continuousDeadlineAt;
      for (let i = 0; i < 13; i++) {
        h.clock.advanceMs(15_000);
        expect(
          (
            await h.request(
              'heartbeat',
              {
                ...envelope('heartbeat-' + i),
                scopeId: 'scope',
                sessionId: h.a.sessionId,
                generation: 0,
                activity: 'supervising',
              },
              tokens.contributor,
            )
          ).status,
        ).toBe(200);
        const input = renewal(assignment, 'renew-' + i, i, i + 1);
        const result = await h.request('lease_renew', input, tokens.contributor);
        expect(result.status).toBe(200);
        expect(result.body.leaseRevision).toBe(i + 1);
        expect(result.body.continuousDeadlineAt).toBe(continuous);
        h.clock.advanceMs(1);
        expect(await h.request('lease_renew', input, tokens.contributor)).toEqual(result);
      }
      expect(
        (
          await h.request(
            'lease_renew',
            { ...renewal(assignment, 'wrong', 13, 14), processInstanceId: 'wrong-process' },
            tokens.contributor,
          )
        ).body.code,
      ).toBe('STALE_ASSIGNMENT');
    },
  );
  it('does not renew a job with host heartbeat and never revives an expired token', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const assignment = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    expect(assignment.token).toHaveLength(43);
    const input = renewal(assignment, 'first');
    const first = await h.request('lease_renew', input, tokens.contributor);
    expect(first.status).toBe(200);
    h.clock.advanceMs(61_000);
    expect(
      (
        await h.request(
          'host_register',
          {
            contractVersion: '1.0',
            correlationId: 'reboot',
            requestId: 'reboot',
            scopeId: 'scope',
            hostId: 'host-a',
            agentId: 'agent-a',
            bootId: 'new-boot',
            roles: ['worker'],
            capabilities: ['typescript'],
            workspaceIds: ['workspace-a'],
            maxConcurrent: 2,
            runnerType: 'cli',
            provider: 'fake',
          },
          tokens.contributor,
        )
      ).status,
    ).toBe(200);
    expect((await h.request('lease_renew', input, tokens.contributor)).body.code).toBe(
      'STALE_ASSIGNMENT',
    );
    expect(h.store.getTask(tenant, h.ids.a)?.state).toBe('claimed');
  });
});

describe.each(['memory', 'sqlite'] as const)('%s review and bounded progress leases', (kind) => {
  it('renews an independent source-bound reviewer for more than three periods', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    await h.request('outcome', await h.outcomeInput(work), tokens.contributor);
    const review = (await h.claim('b', (await h.inbox('b', 'reviewer'))[0]!, 'review'))
      .body as unknown as Assignment;
    await h.verifyReviewSource(review);
    for (let i = 0; i < 13; i++) {
      h.clock.advanceMs(15_000);
      await h.request(
        'heartbeat',
        {
          ...envelope('review-host-' + i),
          scopeId: 'scope',
          sessionId: h.b.sessionId,
          generation: 0,
          activity: 'reviewing',
        },
        tokens.other,
      );
      const input = renewal(review, 'review-renew-' + i, i, i + 1);
      const result = await h.request('lease_renew', input, tokens.other);
      expect(result.status).toBe(200);
      expect(await h.request('lease_renew', input, tokens.other)).toEqual(result);
    }
    expect(h.store.getTask(tenant, h.ids.b)?.state).toBe('blocked');
  });
  it.each(['noProgressMs', 'continuousMs'] as const)(
    'holds unsafe jobs when %s expires despite live host and renewals',
    async (budget) => {
      h = await coordinationHarness(kind, false, { inProcess: true });
      Object.assign(h.shared, { leasePolicy: { [budget]: 60_000 } });
      const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
        .body as unknown as Assignment;
      for (let i = 0; i < 3; i++) {
        h.clock.advanceMs(15_000);
        await h.request(
          'heartbeat',
          {
            ...envelope('host-' + i),
            scopeId: 'scope',
            sessionId: h.a.sessionId,
            generation: 0,
            activity: 'host alive',
          },
          tokens.contributor,
        );
        await h.request(
          'heartbeat',
          {
            ...envelope('other-host-' + i),
            scopeId: 'scope',
            sessionId: h.b.sessionId,
            generation: 0,
            activity: 'waiting',
          },
          tokens.other,
        );
        const input = renewal(work, 'bounded-' + i, i, i + 1);
        if (budget === 'continuousMs')
          Object.assign(input, {
            progressSequence: i + 1,
            progressDigest: hash('real changed progress ' + i),
          });
        expect((await h.request('lease_renew', input, tokens.contributor)).status).toBe(200);
      }
      h.clock.advanceMs(15_000);
      expect(
        (await h.request('lease_renew', renewal(work, 'expired', 3, 4), tokens.contributor)).body
          .code,
      ).toBe('STALE_ASSIGNMENT');
      const status = await h.request('status', {
        contractVersion: '1.0',
        correlationId: 'expired',
        runId: h.runId,
      });
      expect(status.body.leases).toMatchObject([{ state: 'suspect' }]);
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.quarantines).toHaveLength(1);
      expect(h.store.getTask(tenant, h.ids.a)?.state).toBe('claimed');
      expect((await h.inbox('b', 'worker')).filter((i) => i.taskId === h!.ids.a)).toEqual([]);
    },
  );
  it('rejects sequence/progress conflicts and wrong tokens before any lease extension', async () => {
    h = await coordinationHarness(kind, false, { inProcess: true });
    const work = (await h.claim('a', (await h.inbox('a', 'worker'))[0]!))
      .body as unknown as Assignment;
    for (const patch of [
      { renewSequence: 2 },
      { expectedLeaseRevision: 3 },
      { progressSequence: 1 },
      { progressDigest: hash('unsequenced') },
      { token: 'A'.repeat(43) },
    ]) {
      expect(
        (
          await h.request(
            'lease_renew',
            { ...renewal(work, 'invalid-' + JSON.stringify(patch)), ...patch },
            tokens.contributor,
          )
        ).status,
      ).toBeGreaterThanOrEqual(400);
    }
    const advance = {
      ...renewal(work, 'progress'),
      progressSequence: 1,
      progressDigest: hash('progress'),
    };
    expect((await h.request('lease_renew', advance, tokens.contributor)).status).toBe(200);
    expect(
      (
        await h.request(
          'lease_renew',
          { ...renewal(work, 'regress', 1, 2), progressSequence: 0 },
          tokens.contributor,
        )
      ).body.code,
    ).toBe('CONFLICT');
    expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]!.leaseRevision).toBe(
      1,
    );
  });
  it('keeps an idle planned standby planner alive past noProgressMs when renewing as waiting', async () => {
    h = await coordinationHarness(kind, true, { inProcess: true });
    Object.assign(h.shared, { leasePolicy: { noProgressMs: 60_000, continuousMs: 600_000 } });
    const planner = await plannedPlanner(h);
    for (let i = 0; i < 6; i++) {
      h.clock.advanceMs(15_000);
      expect(
        (
          await h.request(
            'heartbeat',
            {
              ...envelope('planner-hb-' + i),
              scopeId: 'scope',
              sessionId: h.a.sessionId,
              generation: 0,
              activity: 'supervising',
            },
            tokens.contributor,
          )
        ).status,
      ).toBe(200);
      const renewed = await h.request(
        'lease_renew',
        {
          ...renewal(planner, 'planner-wait-' + i, i, i + 1),
          processState: 'waiting',
        },
        tokens.contributor,
      );
      expect(renewed.status).toBe(200);
    }
    const status = await h.request('status', {
      contractVersion: '1.0',
      correlationId: 'planner-alive',
      runId: h.runId,
    });
    expect(status.body.planningState).toBe('planned');
    expect(status.body.leases).toMatchObject([
      { assignmentId: planner.assignmentId, state: 'active' },
    ]);
  });
  it.each([false, true])(
    'renews standby beyond four hours with advancing planner=%s',
    async (advancingPlanner) => {
      h = await coordinationHarness(kind, true, { inProcess: true });
      Object.assign(h.shared, { leasePolicy: { noProgressMs: 60_000 } });
      const planner = await plannedPlanner(h);
      const workClaim = await h.claim('a', (await h.inbox('a', 'worker'))[0]!, 'worker');
      expect(workClaim.status).toBe(200);
      const work = workClaim.body as unknown as Assignment;
      let plannerRevision = 0;
      let renewedPlanner = planner;
      const progressFor = async (
        iterations: number,
        input: Record<string, unknown>,
        token: string,
        continuousDeadlineAt: string,
      ) => {
        for (let i = 0; i < iterations; i++) {
          h!.clock.advanceMs(45_000);
          await heartbeatHosts(h!, 'long-host-' + plannerRevision);
          const renewed = await h!.request(
            'lease_renew',
            {
              ...renewal(planner, 'long-planner-' + plannerRevision, plannerRevision),
              ...(advancingPlanner
                ? {
                    progressSequence: plannerRevision + 1,
                    progressDigest: hash('planner-checkpoint-' + plannerRevision),
                  }
                : {}),
            },
            tokens.contributor,
          );
          expect(renewed.status, JSON.stringify(renewed.body)).toBe(200);
          renewedPlanner = renewed.body as unknown as Assignment;
          plannerRevision++;
          const progress = await h!.request(
            'lease_renew',
            {
              ...input,
              ...envelope('long-progress-' + plannerRevision),
              expectedLeaseRevision: i,
              renewSequence: i + 1,
              progressSequence: i + 1,
              progressDigest: hash('checkpoint-' + plannerRevision),
              processState: 'running',
            },
            token,
          );
          expect(progress.status, JSON.stringify(progress.body)).toBe(200);
          expect(progress.body.continuousDeadlineAt).toBe(continuousDeadlineAt);
        }
      };

      await progressFor(
        240,
        renewal(work, 'worker-progress'),
        tokens.contributor,
        work.continuousDeadlineAt,
      );
      const outcome = await h.outcomeInput(work);
      for (const artifact of outcome.artifacts) artifact.shareWithTaskIds = [work.taskId!];
      expect((await h.request('outcome', outcome, tokens.contributor)).status).toBe(200);
      // Seed the integration-to-QA boundary; exercise actual QA claim and lease authority.
      h.shared.credentials[2]!.roles.push('qa');
      const grant = h.store.getSharedGrant(tenant, 'scope', 'pool-b')!;
      grant.roles.push('qa');
      h.store.putSharedGrant(grant);
      const session = h.store.getSharedSession(tenant, String(h.b.sessionId))!;
      session.roles.push('qa');
      h.store.putSharedSession(session);
      const run = h.store.getSharedRun(tenant, h.runId)!;
      run.stage = 'in_qa';
      run.qaState = 'in_qa';
      run.qaAttempt = 0;
      run.reviewedIntegrationSha = 'a'.repeat(40);
      run.coordination!.invitations.push({
        messageId: 'long-qa-invitation',
        mailboxActorId: h.store.getSharedScope(tenant, 'scope')!.mailboxes!.reviewer,
        kind: 'qa',
        state: 'active',
        eligibilityGeneration: 0,
        attempt: 0,
        reviewedIntegrationSha: run.reviewedIntegrationSha,
      });
      h.store.putSharedRun(run);
      const qa = await h.request(
        'claim',
        {
          ...envelope('long-qa-claim'),
          runId: h.runId,
          sessionId: h.b.sessionId,
          generation: h.b.generation,
          kind: 'qa',
          expectedAttempt: 0,
          expectedIntegrationSha: run.reviewedIntegrationSha,
          invitationMessageId: 'long-qa-invitation',
          processInstanceId: 'long-qa-process',
        },
        tokens.other,
      );
      expect(qa.status, JSON.stringify(qa.body)).toBe(200);
      await progressFor(
        120,
        {
          runId: h.runId,
          sessionId: h.b.sessionId,
          generation: h.b.generation,
          assignmentId: qa.body.assignmentId,
          token: qa.body.token,
          processInstanceId: qa.body.processInstanceId,
          kind: 'qa',
          attempt: 0,
          expectedIntegrationSha: run.reviewedIntegrationSha,
        },
        tokens.other,
        String(qa.body.continuousDeadlineAt),
      );
      const now = h.clock.now().getTime();
      expect(now).toBeGreaterThan(Date.parse(planner.continuousDeadlineAt));
      expect(renewedPlanner.noProgressDeadlineAt).toBe(new Date(now + 60_000).toISOString());
      expect(renewedPlanner.continuousDeadlineAt).toBe(new Date(now + 14_400_000).toISOString());
      expect(renewedPlanner.leaseExpiresAt).toBe(new Date(now + 60_000).toISOString());
      const stored = h.store.getSharedRun(tenant, h.runId)!;
      expect(stored.planningState).toBe('planned');
      expect(
        stored.coordination!.assignments.find((a) => a.assignmentId === planner.assignmentId),
      ).toMatchObject({
        state: 'active',
        progressSequence: advancingPlanner ? 360 : 0,
        leaseRevision: 360,
        noProgressDeadlineAt: renewedPlanner.noProgressDeadlineAt,
        continuousDeadlineAt: renewedPlanner.continuousDeadlineAt,
      });
      expect(stored.coordination!.quarantines).toEqual([]);
    },
  );
  it.each(['running', 'claimed', 'pending prerequisite', 'approved change'] as const)(
    'stops extending the continuous budget when standby returns to %s planning',
    async (activity) => {
      h = await coordinationHarness(kind, true, { inProcess: true });
      Object.assign(h.shared, { leasePolicy: { noProgressMs: 120_000, continuousMs: 60_000 } });
      const planner = await plannedPlanner(h);
      h.clock.advanceMs(15_000);
      const standby = await h.request(
        'lease_renew',
        renewal(planner, 'standby'),
        tokens.contributor,
      );
      expect(standby.status).toBe(200);
      expect(standby.body.continuousDeadlineAt).toBe(
        new Date(h.clock.now().getTime() + 60_000).toISOString(),
      );

      if (activity === 'claimed') {
        const run = h.store.getSharedRun(tenant, h.runId)!;
        run.planningState = 'claimed';
        h.store.putSharedRun(run);
      } else if (activity === 'pending prerequisite' || activity === 'approved change') {
        const change = await h.request('change_request', {
          ...envelope('replanning-work'),
          runId: h.runId,
          blocker: {
            classification:
              activity === 'pending prerequisite' ? 'in_scope_prerequisite' : 'owner_decision',
            reason: 'Planning work remains',
            affectedTaskIds: h.store.listTasks(h.runId).map((task) => task.id),
            evidenceDigest: hash('replanning-work'),
          },
        });
        expect(change.status, JSON.stringify(change.body)).toBe(200);
        if (activity === 'approved change') {
          expect(
            (
              await h.request('change_decide', {
                ...envelope('approve-replanning-work'),
                runId: h.runId,
                changeRequestId: change.body.requestId,
                expectedRevision: change.body.revision,
                decision: 'approved',
                reason: 'Approved planning work',
              })
            ).status,
          ).toBe(200);
        }
        expect(h.store.getSharedRun(tenant, h.runId)!.planningState).toBe('planned');
      }

      for (let i = 1; i <= 3; i++) {
        h.clock.advanceMs(15_000);
        await heartbeatHosts(h, 'active-host-' + i);
        const renewed = await h.request(
          'lease_renew',
          {
            ...renewal(planner, 'active-planner-' + i, i),
            ...(activity === 'running' ? { processState: 'running' } : {}),
            ...(activity === 'running' && i > 1
              ? {
                  progressSequence: i,
                  progressDigest: hash('active-' + i),
                }
              : {}),
          },
          tokens.contributor,
        );
        expect(renewed.status, JSON.stringify(renewed.body)).toBe(200);
        expect(renewed.body.continuousDeadlineAt).toBe(standby.body.continuousDeadlineAt);
        expect(renewed.body.noProgressDeadlineAt).toBe(
          activity === 'running' && i > 1
            ? new Date(h.clock.now().getTime() + 120_000).toISOString()
            : standby.body.noProgressDeadlineAt,
        );
        expect(renewed.body.leaseExpiresAt).toBe(standby.body.continuousDeadlineAt);
      }
      h.clock.advanceMs(15_000);
      await heartbeatHosts(h, 'active-expired');
      expect(
        (await h.request('lease_renew', renewal(planner, 'active-expired', 4), tokens.contributor))
          .body.code,
      ).toBe('STALE_ASSIGNMENT');
    },
  );
  it.each(['leaseExpiresAt', 'noProgressDeadlineAt', 'continuousDeadlineAt'] as const)(
    'never revives a standby planner at its expired %s',
    async (deadline) => {
      h = await coordinationHarness(kind, true, { inProcess: true });
      Object.assign(h.shared, {
        leasePolicy: {
          noProgressMs: deadline === 'noProgressDeadlineAt' ? 30_000 : 120_000,
          continuousMs: deadline === 'continuousDeadlineAt' ? 30_000 : 120_000,
        },
      });
      const planner = await plannedPlanner(h);
      h.clock.advanceMs(15_000);
      await heartbeatHosts(h, 'before-standby-expiry');
      h.clock.advanceMs(Date.parse(planner[deadline]) - h.clock.now().getTime());
      await heartbeatHosts(h, 'expired-standby');
      const expired = await h.request(
        'lease_renew',
        renewal(planner, 'expired-standby'),
        tokens.contributor,
      );
      expect(expired.body.code).toBe('STALE_ASSIGNMENT');
      expect(h.store.getSharedRun(tenant, h.runId)!.coordination!.assignments[0]).toMatchObject({
        leaseRevision: 0,
        leaseExpiresAt: planner.leaseExpiresAt,
        noProgressDeadlineAt: planner.noProgressDeadlineAt,
        continuousDeadlineAt: planner.continuousDeadlineAt,
      });
    },
  );
});
