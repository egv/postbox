import { afterEach, describe, expect, it } from 'vitest';
import {
  coordinationHarness,
  renewal,
  type CoordinationHarness,
  type Assignment,
} from '../helpers/shared-026.coordination';
import { tokens, envelope, tenant, hash } from '../helpers/shared-026';
let h: CoordinationHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});
describe.each(['memory', 'sqlite'] as const)('%s per-process leases', (kind) => {
  it.each([false, true])(
    'renews %s planning/work through multiple lease periods without heartbeat or replay authority',
    async (planning) => {
      h = await coordinationHarness(kind, planning);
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
    h = await coordinationHarness(kind);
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
    h = await coordinationHarness(kind);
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
      h = await coordinationHarness(kind);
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
    h = await coordinationHarness(kind);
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
    h = await coordinationHarness(kind, true);
    Object.assign(h.shared, { leasePolicy: { noProgressMs: 60_000, continuousMs: 600_000 } });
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
});
