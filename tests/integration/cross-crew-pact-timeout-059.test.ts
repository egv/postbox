import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, hash, scopeInput, tenant, tokens } from '../helpers/shared-026';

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

  it.each(['active', 'completed'] as const)(
    'sweeps an older proposer timeout without altering newer %s worker work',
    async (state) => {
      await h.service.execute('scope_put', tokens.operator, {
        ...scopeInput('short-pact-timeout'),
        expectedRevision: 1,
        pactTimeoutSeconds: 1,
      });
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
      const overlap = h.taskId(h.newer);
      const workInvitation = invites(h.newer).find(
        (row) => row.kind === 'work' && row.taskId === overlap && row.state === 'active',
      )!;
      const coordination = invites(h.newer).find(
        (row) => row.kind === 'coordination' && row.state === 'active',
      )!;
      expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('blocked');
      const worker = (await h.service.execute('claim', tokens.contributor, {
        ...envelope('newer-worker-claim'),
        ...h.session,
        runId: h.newer,
        kind: 'work',
        taskId: overlap,
        expectedAttempt: 0,
        invitationMessageId: workInvitation.messageId,
        processInstanceId: 'newer-worker-process',
      })) as { assignmentId: string; token: string; processInstanceId: string };
      const completeWork = async () => {
        h.config.artifactOrigins = ['https://artifacts.invalid'];
        await h.service.execute('outcome', tokens.contributor, {
          ...envelope('newer-worker-completed'),
          ...h.session,
          assignmentId: worker.assignmentId,
          token: worker.token,
          processInstanceId: worker.processInstanceId,
          runId: h.newer,
          taskId: overlap,
          attempt: 0,
          outcome: 'completed',
          sourceDigest: hash('worker-source'),
          evidenceDigest: hash('worker-evidence'),
          checks: [{ name: 'test', status: 'pass', evidenceDigest: hash('worker-evidence') }],
          artifacts: [
            {
              uri: 'https://artifacts.invalid/source',
              digest: hash('worker-source'),
              kind: 'source',
              shareWithTaskIds: [overlap],
            },
            {
              uri: 'https://artifacts.invalid/evidence',
              digest: hash('worker-evidence'),
              kind: 'evidence',
              shareWithTaskIds: [overlap],
            },
          ],
        });
      };
      if (state === 'completed') await completeWork();
      const before = h.store.getTask(tenant, overlap);
      const assignmentBefore = metadata(h.newer).coordination!.assignments.find(
        (row) => row.assignmentId === worker.assignmentId,
      );
      h.clock.advanceMs(1000);
      await h.service.webhooks.runOnce();
      await inbox();
      expect(pact()).toMatchObject({
        pactId: proposed.pactId,
        state: 'accepted',
        kind: 'sequence',
      });
      expect(h.store.getTask(tenant, overlap)).toEqual(before);
      expect(
        metadata(h.newer).coordination!.assignments.find(
          (row) => row.assignmentId === worker.assignmentId,
        ),
      ).toEqual(assignmentBefore);
      expect(metadata(h.older).waitReason).toBe(
        state === 'active' ? 'waiting_on_peer_pact' : 'none',
      );
      expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe(
        state === 'active' ? 'blocked' : 'ready',
      );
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
      await h.service.webhooks.runOnce();
      await inbox();
      expect(pact()).toMatchObject({ state: 'accepted', kind: 'sequence' });
      if (state === 'active') {
        await completeWork();
        await h.service.webhooks.runOnce();
        await inbox();
        expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('ready');
        expect(h.store.getTask(tenant, overlap)?.state).toBe('completed');
        expect(h.store.listCrossCrewDependencies(tenant, 'scope')[0]!.state).toBe('waiting');
      }
    },
  );

  it.each(['timeout', 'expired-response', 'round-2-impasse'] as const)(
    'terminates a public reverse-sequence cycle through %s',
    async (path) => {
      await h.service.execute('scope_put', tokens.operator, {
        ...scopeInput('cyclic-timeout'),
        expectedRevision: 1,
        pactTimeoutSeconds: 1,
      });
      const planner = h.olderAssignment;
      const reverse = (await h.service.execute('pact_propose', tokens.contributor, {
        ...envelope('older-reverse-proposal'),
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
            reason: 'Initially consume the newer schema first',
            dependencies: [
              {
                dependentRunId: h.older,
                dependentTaskId: h.taskId(h.older),
                upstreamRunId: h.newer,
                gitMode: 'wait_only',
              },
            ],
          },
        },
      })) as CrossCrewPact;
      const reverseAssignment = await h.claimResponse(reverse, 'claim-reverse-response');
      await h.service.execute(
        'pact_respond',
        tokens.contributor,
        h.respondInput(reverse, reverseAssignment, 'accept-reverse'),
      );
      expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('blocked');
      let pending = (await h.service.execute(
        'pact_propose',
        tokens.contributor,
        h.proposeInput('newer-overlap-proposal'),
      )) as CrossCrewPact;
      expect(h.store.getTask(tenant, h.taskId(h.newer))!.state).toBe('blocked');
      if (path === 'timeout') {
        h.clock.advanceMs(1000);
        await h.service.webhooks.runOnce();
      } else {
        let assignment = await h.claimResponse(pending, 'claim-overlap-response');
        if (path === 'round-2-impasse') {
          pending = (await h.service.execute('pact_respond', tokens.contributor, {
            ...h.respondInput(pending, assignment, 'counter-overlap'),
            action: 'counter',
            proposal: {
              kind: 'shared_contract',
              terms: { reason: 'Try a shared contract', contracts: ['API.v2'] },
            },
          })) as CrossCrewPact;
          assignment = await h.claimResponse(pending, 'claim-counter-response');
        } else {
          h.clock.advanceMs(1000);
        }
        await h.service.execute('pact_respond', tokens.contributor, {
          ...h.respondInput(pending, assignment, 'resolve-overlap'),
          action: path === 'round-2-impasse' ? 'reject' : 'accept',
        });
      }
      await inbox();
      expect(h.store.getCrossCrewPact(tenant, 'scope', pending.pactId)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expect(h.store.getCrossCrewPact(tenant, 'scope', reverse.pactId)).toMatchObject({
        state: 'superseded',
      });
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            dependentRunId: h.older,
            upstreamRunId: h.newer,
            state: 'cancelled',
          }),
          expect.objectContaining({
            dependentRunId: h.newer,
            upstreamRunId: h.older,
            state: 'waiting',
          }),
        ]),
      );
      expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('ready');
      expect(h.store.getTask(tenant, h.taskId(h.newer))!.state).toBe('blocked');
      const ledger = h.store.listCrossCrewDependencies(tenant, 'scope');
      await h.service.webhooks.runOnce();
      await inbox();
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(ledger);
    },
  );
});
