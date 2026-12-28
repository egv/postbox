import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, scopeInput, tenant, tokens } from '../helpers/shared-026';

describe.each(['memory', 'sqlite'] as const)('%s public cyclic pact fallback', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  beforeEach(async () => {
    h = await pactHarness(kind);
    await h.service.execute('scope_put', tokens.operator, {
      ...scopeInput('short-cyclic-timeout'),
      expectedRevision: 1,
      pactTimeoutSeconds: 1,
    });
  });
  afterEach(async () => {
    await h?.close();
  });

  it.each(['timeout', 'expired-response', 'round-2-impasse'] as const)(
    'releases older work after %s replaces an accepted reverse agreement',
    async (path) => {
      const planner = h.olderAssignment;
      const reverse = (await h.service.execute('pact_propose', tokens.contributor, {
        ...envelope('reverse-proposal'),
        ...h.session,
        runId: h.older,
        assignmentId: planner.assignmentId,
        token: planner.token,
        processInstanceId: planner.processInstanceId,
        expectedRevision: h.store.getCrewRevision(tenant, h.older),
        targetRunId: h.newer,
        proposal: {
          kind: 'sequence',
          terms: {
            reason: 'Initially wait for the newer implementation',
            dependencies: [
              {
                dependentRunId: h.older,
                dependentTaskId: h.taskId(h.older),
                upstreamRunId: h.newer,
                upstreamTaskId: h.taskId(h.newer),
                gitMode: 'wait_only',
              },
            ],
          },
        },
      })) as CrossCrewPact;
      const reverseAssignment = await h.claimResponse(reverse, 'claim-reverse');
      await h.service.execute(
        'pact_respond',
        tokens.contributor,
        h.respondInput(reverse, reverseAssignment, 'accept-reverse'),
      );
      const reverseDependency = h.store.listCrossCrewDependencies(tenant, 'scope')[0]!;
      expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('blocked');
      expect(h.store.getTask(tenant, h.taskId(h.newer))?.state).toBe('ready');

      const pending = (await h.service.execute(
        'pact_propose',
        tokens.contributor,
        h.proposeInput('overlapping-proposal'),
      )) as CrossCrewPact;
      expect(h.store.getTask(tenant, h.taskId(h.newer))?.state).toBe('blocked');
      h.restart();
      if (path === 'timeout') {
        h.clock.advanceMs(1000);
        await h.service.webhooks.runOnce();
      } else if (path === 'expired-response') {
        const late = await h.claimResponse(pending, 'claim-late-response');
        h.clock.advanceMs(1000);
        await expect(
          h.service.execute(
            'pact_respond',
            tokens.contributor,
            h.respondInput(pending, late, 'expired-accept'),
          ),
        ).resolves.toMatchObject({ state: 'accepted', kind: 'sequence' });
      } else {
        const first = await h.claimResponse(pending, 'claim-counter');
        const countered = (await h.service.execute('pact_respond', tokens.contributor, {
          ...h.respondInput(pending, first, 'counter-offer'),
          action: 'counter',
          proposal: {
            kind: 'shared_contract',
            terms: { reason: 'Use one shared API', contracts: ['API.v2'] },
          },
        })) as CrossCrewPact;
        const second = await h.claimResponse(countered, 'claim-impasse');
        await h.service.execute('pact_respond', tokens.contributor, {
          ...h.respondInput(countered, second, 'reject-counter'),
          action: 'reject',
        });
      }

      expect(h.store.getCrossCrewPact(tenant, 'scope', pending.pactId)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expect(h.store.getCrossCrewPact(tenant, 'scope', reverse.pactId)?.state).toBe('superseded');
      expect(h.store.getCrossCrewDependency(tenant, 'scope', reverseDependency.depId)?.state).toBe(
        'cancelled',
      );
      const dependencies = h.store.listCrossCrewDependencies(tenant, 'scope');
      expect(dependencies.filter((dependency) => dependency.state !== 'cancelled')).toEqual([
        expect.objectContaining({
          dependentRunId: h.newer,
          dependentTaskId: h.taskId(h.newer),
          upstreamRunId: h.older,
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
        }),
      ]);
      expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('ready');
      expect(h.store.getTask(tenant, h.taskId(h.newer))?.state).toBe('blocked');
      const invitation = h.store
        .getSharedRun(tenant, h.older)!
        .coordination!.invitations.find(
          (row) =>
            row.kind === 'work' && row.taskId === h.taskId(h.older) && row.state === 'active',
        )!;
      expect(invitation).toBeDefined();
      await expect(
        h.service.execute('claim', tokens.contributor, {
          ...envelope('claim-released-older'),
          ...h.session,
          runId: h.older,
          kind: 'work',
          taskId: h.taskId(h.older),
          expectedAttempt: 0,
          invitationMessageId: invitation.messageId,
          processInstanceId: 'older-worker',
        }),
      ).resolves.toMatchObject({ kind: 'work', runId: h.older });
      await h.service.webhooks.runOnce();
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(dependencies);
    },
  );
});
