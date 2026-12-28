import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, scopeInput, tenant, tokens } from '../helpers/shared-026';

describe.each(['memory', 'sqlite'] as const)('%s deferred fallback ownership', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  beforeEach(async () => {
    h = await pactHarness(kind);
  });
  afterEach(async () => h?.close());

  const metadata = (runId: string) => h.store.getSharedRun(tenant, runId)!;
  const inbox = () =>
    h.service.execute('inbox', tokens.contributor, {
      contractVersion: '1.0',
      correlationId: 'deferred-fallback-inbox',
      scopeId: 'scope',
      ...h.session,
      role: 'worker',
      waitMs: 0,
      limit: 100,
    });

  it.each(['before', 'after'] as const)(
    'retains the older hold when a newer worker defers %s fallback, including after restart',
    async (timing) => {
      await h.service.execute('scope_put', tokens.operator, {
        ...scopeInput('deferred-fallback-timeout'),
        expectedRevision: 1,
        pactTimeoutSeconds: 1,
      });
      const planner = h.olderAssignment;
      const pact = (await h.service.execute('pact_propose', tokens.contributor, {
        ...envelope('deferred-older-proposal'),
        ...h.session,
        runId: h.older,
        assignmentId: planner.assignmentId,
        token: planner.token,
        processInstanceId: planner.processInstanceId,
        expectedRevision: h.store.getCrewRevision(tenant, h.older),
        targetRunId: h.newer,
        proposal: {
          kind: 'shared_contract',
          terms: { reason: 'One shared contract', contracts: ['API.v2'] },
        },
      })) as CrossCrewPact;
      const taskId = h.taskId(h.newer);
      const invitation = metadata(h.newer).coordination!.invitations.find(
        (row) => row.kind === 'work' && row.taskId === taskId && row.state === 'active',
      )!;
      const worker = (await h.service.execute('claim', tokens.contributor, {
        ...envelope('deferred-newer-worker'),
        ...h.session,
        runId: h.newer,
        kind: 'work',
        taskId,
        expectedAttempt: 0,
        invitationMessageId: invitation.messageId,
        processInstanceId: 'deferred-worker-process',
      })) as { assignmentId: string };
      const defer = () => {
        // Restore the durable state produced by verification deferral. In this
        // state task.state alone cannot establish that the worker relinquished it.
        const newer = metadata(h.newer);
        newer.coordination!.assignments.find(
          (row) => row.assignmentId === worker.assignmentId,
        )!.state = 'waiting_verification';
        h.store.putSharedRun(newer);
        h.store.updateTask({
          ...h.store.getTask(tenant, taskId)!,
          state: 'blocked',
          claimedBy: null,
        });
      };
      if (timing === 'before') defer();
      h.clock.advanceMs(1000);
      await h.service.webhooks.runOnce();
      if (timing === 'after') defer();
      h.restart();
      await h.service.webhooks.runOnce();
      await inbox();
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('blocked');
      expect(metadata(h.older).waitReason).toBe('waiting_on_peer_pact');
      expect(
        metadata(h.older).coordination!.invitations.some(
          (row) =>
            row.kind === 'work' && row.taskId === h.taskId(h.older) && row.state === 'active',
        ),
      ).toBe(false);
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([
        expect.objectContaining({
          dependentRunId: h.newer,
          upstreamRunId: h.older,
          state: 'waiting',
        }),
      ]);

      const newer = metadata(h.newer);
      newer.coordination!.assignments.find(
        (row) => row.assignmentId === worker.assignmentId,
      )!.state = 'fenced';
      h.store.putSharedRun(newer);
      await h.service.webhooks.runOnce();
      await inbox();
      expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('ready');
      expect(h.store.getTask(tenant, taskId)!.state).toBe('blocked');
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')[0]!.state).toBe('waiting');
    },
  );
});
