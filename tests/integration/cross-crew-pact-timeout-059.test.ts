import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, scopeInput, tenant, tokens } from '../helpers/shared-026';

describe.each(['memory', 'sqlite'] as const)('%s bounded pact timeout scheduling', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  beforeEach(async () => {
    h = await pactHarness(kind);
  });
  afterEach(async () => {
    await h?.close();
  });
  const metadata = (runId: string) => h.store.getSharedRun(tenant, runId)!;
  const invites = (runId: string) => metadata(runId).coordination!.invitations;
  const pact = () => h.store.listCrossCrewPacts(tenant, 'scope')[0]!;
  const inbox = () =>
    h.service.execute('inbox', tokens.contributor, {
      contractVersion: '1.0',
      correlationId: 'timeout-inbox',
      scopeId: 'scope',
      ...h.session,
      role: 'planner',
      waitMs: 0,
      limit: 100,
    });

  it.each(['timeout', 'round-2-impasse'] as const)(
    'fences newer claims from an older proposal through %s and coordinator restart',
    async (path) => {
      await h.service.execute('scope_put', tokens.operator, {
        ...scopeInput('short-pact-timeout'),
        expectedRevision: 1,
        pactTimeoutSeconds: 1,
      });
      const overlap = h.taskId(h.newer);
      const workInvitation = invites(h.newer).find(
        (row) => row.kind === 'work' && row.taskId === overlap && row.state === 'active',
      )!;
      const olderPlanner = h.olderAssignment;
      const proposed = (await h.service.execute('pact_propose', tokens.contributor, {
        ...envelope('older-proposes-to-newer'),
        ...h.session,
        runId: h.older,
        assignmentId: olderPlanner.assignmentId,
        token: olderPlanner.token,
        processInstanceId: olderPlanner.processInstanceId,
        expectedRevision: h.store.getCrewRevision(tenant, h.older),
        targetRunId: h.newer,
        proposal: {
          kind: 'shared_contract',
          terms: { reason: 'One billing contract', contracts: ['API.v2'] },
        },
      })) as CrossCrewPact;
      expect(Date.parse(proposed.expiresAt)).toBe(h.clock.now().getTime() + 1000);
      const coordination = invites(h.newer).find(
        (row) => row.kind === 'coordination' && row.state === 'active',
      )!;
      for (const runId of [h.older, h.newer])
        expect(h.store.getTask(tenant, h.taskId(runId))?.state).toBe('blocked');
      expect(
        invites(h.newer).find((row) => row.messageId === workInvitation.messageId)?.state,
      ).toBe('retired');
      const claimNewer = (requestId: string) =>
        h.service.execute('claim', tokens.contributor, {
          ...envelope(requestId),
          ...h.session,
          runId: h.newer,
          kind: 'work',
          taskId: overlap,
          expectedAttempt: 0,
          invitationMessageId: workInvitation.messageId,
          processInstanceId: 'newer-worker-process',
        });
      await expect(claimNewer('newer-worker-claim')).rejects.toMatchObject({
        code: 'STALE_ASSIGNMENT',
      });
      // Cached maps are not hold authority: recovery must reconstruct both sides.
      for (const runId of [h.older, h.newer]) {
        const record = metadata(runId) as ReturnType<typeof metadata> & { pactHolds?: unknown };
        delete record.pactHolds;
        h.store.putSharedRun(record);
      }
      h.restart();
      await inbox();
      await expect(claimNewer('newer-worker-claim-after-restart')).rejects.toMatchObject({
        code: 'STALE_ASSIGNMENT',
      });
      if (path === 'round-2-impasse') {
        const first = await h.claimResponse(proposed);
        const countered = (await h.service.execute('pact_respond', tokens.contributor, {
          ...h.respondInput(proposed, first, 'counter-offer'),
          action: 'counter',
          proposal: {
            kind: 'shared_contract',
            terms: { reason: 'Counter', contracts: ['API.v3'] },
          },
        })) as CrossCrewPact;
        const second = await h.claimResponse(countered, 'claim-round-2');
        await h.service.execute('pact_respond', tokens.contributor, {
          ...h.respondInput(countered, second, 'reject-round-2'),
          action: 'reject',
        });
      } else {
        h.clock.advanceMs(1000);
        await h.service.webhooks.runOnce();
        await inbox();
      }
      expect(pact()).toMatchObject({
        pactId: proposed.pactId,
        state: 'accepted',
        kind: 'sequence',
      });
      expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('ready');
      expect(h.store.getTask(tenant, overlap)?.state).toBe('blocked');
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([
        expect.objectContaining({
          dependentRunId: h.newer,
          dependentTaskId: overlap,
          upstreamRunId: h.older,
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
        }),
      ]);
      expect(invites(h.newer).find((row) => row.messageId === coordination.messageId)?.state).toBe(
        'retired',
      );
      await expect(claimNewer('newer-worker-claim-after-fallback')).rejects.toMatchObject({
        code: 'STALE_ASSIGNMENT',
      });
      await h.service.webhooks.runOnce();
      await inbox();
      expect(pact()).toMatchObject({ state: 'accepted', kind: 'sequence' });
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toHaveLength(1);
    },
  );
});
