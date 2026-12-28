import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import type { CrossCrewPactRun } from '../../src/services/cross-crew-pacts';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, hash, scopeInput, tenant, tokens } from '../helpers/shared-026';

describe.each(['memory', 'sqlite'] as const)('%s legacy pact execution drain', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  beforeEach(async () => {
    h = await pactHarness(kind);
  });
  afterEach(async () => {
    await h?.close();
  });
  const inbox = async () => {
    await h.service.webhooks.runOnce();
    return h.service.execute('inbox', tokens.contributor, {
      contractVersion: '1.0',
      correlationId: 'legacy-drain-inbox',
      scopeId: 'scope',
      ...h.session,
      role: 'planner',
      waitMs: 0,
      limit: 100,
    });
  };

  it.each(['work', 'review'] as const)(
    'holds older work until preexisting newer %s drains, including after restart',
    async (stage) => {
      await h.service.execute('scope_put', tokens.operator, {
        ...scopeInput('same-user-review'),
        expectedRevision: 1,
        reviewIndependence: 'distinct_member',
      });
      const taskId = h.taskId(h.newer);
      const invitation = h.store
        .getSharedRun(tenant, h.newer)!
        .coordination!.invitations.find(
          (row) => row.kind === 'work' && row.taskId === taskId && row.state === 'active',
        )!;
      const worker = (await h.service.execute('claim', tokens.contributor, {
        ...envelope('legacy-worker-claim'),
        ...h.session,
        runId: h.newer,
        kind: 'work',
        taskId,
        expectedAttempt: 0,
        invitationMessageId: invitation.messageId,
        processInstanceId: 'legacy-worker',
      })) as { assignmentId: string; token: string; processInstanceId: string };
      h.config.artifactOrigins = ['https://artifacts.invalid'];
      const completeWorker = () =>
        h.service.execute('outcome', tokens.contributor, {
          ...envelope('legacy-worker-completed'),
          ...h.session,
          assignmentId: worker.assignmentId,
          token: worker.token,
          processInstanceId: worker.processInstanceId,
          runId: h.newer,
          taskId,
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
              shareWithTaskIds: [taskId],
            },
            {
              uri: 'https://artifacts.invalid/evidence',
              digest: hash('worker-evidence'),
              kind: 'evidence',
              shareWithTaskIds: [taskId],
            },
          ],
        });
      let active = worker;
      if (stage === 'review') {
        await completeWorker();
        const reviewInvitation = h.store
          .getSharedRun(tenant, h.newer)!
          .coordination!.invitations.find(
            (row) => row.kind === 'review' && row.taskId === taskId && row.state === 'active',
          )!;
        active = (await h.service.execute('claim', tokens.contributor, {
          ...envelope('legacy-review-claim'),
          ...h.session,
          runId: h.newer,
          kind: 'review',
          taskId,
          expectedAttempt: 0,
          expectedSourceDigest: hash('worker-source'),
          invitationMessageId: reviewInvitation.messageId,
          processInstanceId: 'legacy-reviewer',
        })) as typeof worker;
      }

      // Restore the persisted shape permitted by older releases: the older
      // proposer is held while a newer participant already owns its work lease.
      const now = h.clock.now().toISOString();
      const pact: CrossCrewPact = {
        pactId: 'legacy-pact',
        tenantId: tenant,
        scopeId: 'scope',
        proposerRunId: h.older,
        targetRunId: h.newer,
        arbiterMode: 'hybrid',
        kind: 'shared_contract',
        state: 'proposed',
        round: 1,
        createdAt: now,
        updatedAt: now,
        expiresAt: new Date(h.clock.now().getTime() + 1000).toISOString(),
        terms: {
          reason: 'One billing contract',
          contracts: ['API.v2'],
          participants: [h.older, h.newer].map((runId) => ({
            runId,
            createdAt: h.store.getCrewRun(tenant, runId)!.createdAt,
            tasks: [{ taskId: h.taskId(runId), territory: ['src/common'], contracts: ['API.v1'] }],
          })),
        },
      };
      h.store.putCrossCrewPact(pact);
      const older = h.store.getSharedRun(tenant, h.older)! as CrossCrewPactRun;
      older.pactHolds = { [pact.pactId]: [h.taskId(h.older)] };
      h.store.putSharedRun(older);
      h.store.updateTask({
        ...h.store.getTask(tenant, h.taskId(h.older))!,
        state: 'blocked',
        updatedAt: now,
      });
      const activeTask = h.store.getTask(tenant, taskId);
      const activeLease = h.store
        .getSharedRun(tenant, h.newer)!
        .coordination!.assignments.find((row) => row.assignmentId === active.assignmentId);

      h.clock.advanceMs(1000);
      await inbox();
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([
        expect.objectContaining({
          dependentRunId: h.newer,
          dependentTaskId: taskId,
          upstreamRunId: h.older,
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
        }),
      ]);
      expect(h.store.getTask(tenant, taskId)).toEqual(activeTask);
      expect(
        h.store
          .getSharedRun(tenant, h.newer)!
          .coordination!.assignments.find((row) => row.assignmentId === active.assignmentId),
      ).toEqual(activeLease);
      expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('blocked');

      h.restart();
      await inbox();
      expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('blocked');
      if (stage === 'work') await completeWorker();
      else
        await h.service.execute('review', tokens.contributor, {
          ...envelope('legacy-review-completed'),
          ...h.session,
          assignmentId: active.assignmentId,
          token: active.token,
          processInstanceId: active.processInstanceId,
          runId: h.newer,
          taskId,
          attempt: 0,
          decision: 'SHIP',
          sourceDigest: hash('worker-source'),
          evidenceDigest: hash('review-evidence'),
          feedback: 'Accepted existing work',
        });
      await inbox();
      expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('ready');
      expect((h.store.getSharedRun(tenant, h.older)! as CrossCrewPactRun).pactHolds).toEqual({});
      expect(h.store.getCrewRun(tenant, h.newer)?.state).not.toBe('done');
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')[0]?.state).toBe('waiting');
      expect(
        h.store
          .getSharedRun(tenant, h.newer)!
          .coordination!.assignments.find((row) => row.assignmentId === active.assignmentId)?.state,
      ).toBe(stage === 'work' ? 'completed' : 'reviewed');
      expect(h.store.getTask(tenant, h.taskId(h.newer, 'integration'))?.state).toBe('blocked');
      expect(
        h.store
          .getSharedRun(tenant, h.newer)!
          .coordination!.invitations.filter(
            (row) => row.kind === 'review' && row.taskId === taskId && row.state === 'active',
          ),
      ).toEqual([]);
      if (stage === 'work') {
        // An older-release review invitation may still be in the inbox when the
        // new dependency arrives. Claim authority must independently enforce it.
        const metadata = h.store.getSharedRun(tenant, h.newer)!;
        const outcome = metadata.coordination!.outcomes.find((row) => row.taskId === taskId)!;
        metadata.coordination!.invitations.push({
          messageId: 'legacy-stale-review',
          mailboxActorId: invitation.mailboxActorId,
          kind: 'review',
          taskId,
          attempt: 0,
          sourceDigest: outcome.sourceDigest,
          checksDigest: outcome.checksDigest,
          state: 'active',
          eligibilityGeneration: invitation.eligibilityGeneration,
        });
        h.store.putSharedRun(metadata);
        await expect(
          h.service.execute('claim', tokens.contributor, {
            ...envelope('legacy-stale-review-claim'),
            ...h.session,
            runId: h.newer,
            kind: 'review',
            taskId,
            expectedAttempt: 0,
            expectedSourceDigest: hash('worker-source'),
            invitationMessageId: 'legacy-stale-review',
            processInstanceId: 'legacy-stale-reviewer',
          }),
        ).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
        metadata.coordination!.invitations.find(
          (row) => row.messageId === 'legacy-stale-review',
        )!.state = 'retired';
        h.store.putSharedRun(metadata);
      }
      h.store.transaction(() =>
        h.service['crossCrewRuntime'].satisfyDownstreamCrossCrewDependenciesInTx('scope', h.older, {
          now: h.clock.now().toISOString(),
          satisfiedBranch: 'main',
          satisfiedSha: 'a'.repeat(40),
          correlationId: 'legacy-upstream-completed',
          operation: 'reconcile',
        }),
      );
      expect(
        h.store
          .getSharedRun(tenant, h.newer)!
          .coordination!.invitations.filter(
            (row) => row.kind === 'review' && row.taskId === taskId && row.state === 'active',
          ),
      ).toHaveLength(stage === 'work' ? 1 : 0);
    },
  );
});
