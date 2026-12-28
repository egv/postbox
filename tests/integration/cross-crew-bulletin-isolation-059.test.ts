import { describe, expect, it } from 'vitest';
import type {
  SharedBulletinBatchIdentity,
  SharedCredential,
  SharedInvitationRecord,
} from '../../src/domain/shared';
import { CrossCrewBulletins } from '../../src/services/cross-crew-bulletins';
import { sharedServiceAccess } from '../../src/services/shared-access';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import type { SharedInvitations } from '../../src/services/shared/shared-invitations';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, grantInput, hash, registerInput, tenant, tokens } from '../helpers/shared-026';

type Assignment = {
  assignmentId: string;
  runId: string;
  memberId: string;
  token: string;
  processInstanceId: string;
  bulletinBatch: SharedBulletinBatchIdentity;
};

describe.each(['memory', 'sqlite'] as const)('%s bulletin execution isolation', (adapter) => {
  it('preserves active work, review and QA leases, task states and reservations through completion and recovery', async () => {
    const h = await pactHarness(adapter);
    try {
      h.config.artifactOrigins = ['https://artifacts.invalid'];
      const contributor = h.config.credentials[1]!;
      const extraWorkspace = { ...contributor.workspaces[0]!, id: 'coordination' };
      contributor.workspaces.push(extraWorkspace);
      contributor.maxConcurrent = 4;
      h.store.putSharedGrant({
        ...h.store.getSharedGrant(tenant, 'scope', 'pool-a')!,
        workspaces: contributor.workspaces,
        maxConcurrent: 4,
      });
      h.store.putSharedSession({
        ...h.store.getSharedSession(tenant, h.session.sessionId)!,
        workspaceIds: contributor.workspaces.map((row) => row.id),
        maxConcurrent: 4,
      });
      h.store.putSharedScope({
        ...h.store.getSharedScope(tenant, 'scope')!,
        maxConcurrent: 8,
      });
      const reviewer: SharedCredential = {
        ...contributor,
        id: 'independent-reviewer',
        tokenHash: hash(tokens.other),
        userId: 'independent-reviewer',
        poolId: 'pool-b',
        roles: ['reviewer', 'qa'],
        permissions: ['contribute'],
        workspaces: ['review', 'qa'].map((id) => ({
          id,
          repositoryId: '20',
          isolation: 'isolated' as const,
        })),
      };
      h.config.credentials.push(reviewer);
      await h.service.execute('grant_put', tokens.other, {
        ...grantInput('isolation-reviewer-grant'),
        poolId: 'pool-b',
        roles: reviewer.roles,
        workspaces: reviewer.workspaces,
      });
      const reviewSession = (await h.service.execute('host_register', tokens.other, {
        ...registerInput('isolation-reviewer-register'),
        hostId: 'reviewer-host',
        agentId: 'reviewer-agent',
        bootId: 'reviewer-boot',
        roles: reviewer.roles,
        workspaceIds: reviewer.workspaces.map((row) => row.id),
      })) as { sessionId: string; generation: number };
      const metadata = (runId = h.older) => h.store.getSharedRun(tenant, runId)!;
      const invitation = (kind: SharedInvitationRecord['kind'], runId = h.older, taskId?: string) =>
        metadata(runId).coordination!.invitations.find(
          (row) => row.kind === kind && row.state === 'active' && row.taskId === taskId,
        )!;
      const claimWork = (key: string) => {
        const taskId = h.taskId(h.older, key);
        return h.service.execute('claim', tokens.contributor, {
          ...envelope(`isolation-work-${key}`),
          ...h.session,
          runId: h.older,
          kind: 'work',
          taskId,
          expectedAttempt: 0,
          invitationMessageId: invitation('work', h.older, taskId).messageId,
          processInstanceId: `work-${key}`,
        }) as Promise<Assignment>;
      };
      const producer = await claimWork('schema');
      const taskId = h.taskId(h.older, 'schema');
      const sourceDigest = hash('review-source');
      const evidenceDigest = hash('review-evidence');
      await h.service.execute('outcome', tokens.contributor, {
        ...envelope('isolation-work-complete'),
        ...h.session,
        runId: h.older,
        taskId,
        attempt: 0,
        assignmentId: producer.assignmentId,
        processInstanceId: producer.processInstanceId,
        token: producer.token,
        outcome: 'completed',
        sourceDigest,
        evidenceDigest,
        checks: [{ name: 'test', status: 'pass', evidenceDigest }],
        artifacts: [
          {
            uri: 'https://artifacts.invalid/isolation/source',
            digest: sourceDigest,
            kind: 'source',
            shareWithTaskIds: [taskId],
          },
          {
            uri: 'https://artifacts.invalid/isolation/evidence',
            digest: evidenceDigest,
            kind: 'evidence',
            shareWithTaskIds: [taskId],
          },
        ],
      });
      const review = (await h.service.execute('claim', tokens.other, {
        ...envelope('isolation-review'),
        sessionId: reviewSession.sessionId,
        generation: reviewSession.generation,
        runId: h.older,
        kind: 'review',
        taskId,
        expectedAttempt: 0,
        expectedSourceDigest: sourceDigest,
        invitationMessageId: invitation('review', h.older, taskId).messageId,
        processInstanceId: 'review-process',
      })) as Assignment;
      const work = await claimWork('independent');
      const facade = h.service as unknown as {
        boundRun(credential: SharedCredential, runId: string): SharedRunContext;
        invitations: SharedInvitations;
      };
      // Seed the integrated QA stage, then use the real QA claim and lease authority.
      h.store.transaction(() => {
        const context = facade.boundRun(contributor, h.newer);
        context.metadata.qaState = 'in_qa';
        context.metadata.qaAttempt = 0;
        context.metadata.stage = 'in_qa';
        context.metadata.reviewedIntegrationSha = 'a'.repeat(40);
        facade.invitations.publishInvitation(
          contributor,
          context,
          'qa',
          'isolation-qa',
          'reconcile',
        );
        h.store.putSharedRun(context.metadata);
      });
      const qa = (await h.service.execute('claim', tokens.other, {
        ...envelope('isolation-qa-claim'),
        sessionId: reviewSession.sessionId,
        generation: reviewSession.generation,
        runId: h.newer,
        kind: 'qa',
        expectedAttempt: 0,
        expectedIntegrationSha: 'a'.repeat(40),
        invitationMessageId: invitation('qa', h.newer).messageId,
        processInstanceId: 'qa-process',
      })) as Assignment;
      for (const [kind, assignment] of [
        ['work', work],
        ['review', review],
        ['qa', qa],
      ] as const) {
        h.store.insertReservation({
          id: `reservation-${kind}`,
          tenantId: tenant,
          path: `src/${kind}/reserved`,
          holderActorId: assignment.memberId,
          crewRunId: assignment.runId,
          state: 'held',
          createdAt: h.clock.now().toISOString(),
          releasedAt: null,
        });
      }
      const executionState = () => ({
        assignments: [h.older, h.newer].flatMap((runId) =>
          metadata(runId).coordination!.assignments.filter((row) => row.kind !== 'coordination'),
        ),
        tasks: [h.older, h.newer].flatMap((runId) => h.store.listTasks(runId)),
        reservations: h.store.listHeldReservations(tenant),
      });
      const original = executionState();
      expect(
        original.assignments.filter((row) => row.state === 'active').map((row) => row.kind),
      ).toEqual(expect.arrayContaining(['work', 'review', 'qa']));
      expect(original.reservations).toHaveLength(3);
      const bulletinClaim = async (label: string) => {
        sharedServiceAccess(
          {
            credentialId: contributor.id,
            userId: contributor.userId,
            poolId: contributor.poolId,
            tenantId: tenant,
          },
          'scope',
          'reconcile',
        )(() =>
          new CrossCrewBulletins(h.store, h.clock, h.bus, tenant).publish({
            scopeId: 'scope',
            sourceRunId: h.newer,
            milestoneId: label,
            kind: 'peer_contract_changed',
            summary: label,
            paths: ['src/common/api.ts'],
          }),
        );
        await h.service.execute('inbox', tokens.contributor, {
          contractVersion: '1.0',
          correlationId: label,
          ...h.session,
          scopeId: 'scope',
          role: 'planner',
          waitMs: 0,
          limit: 100,
        });
        const wake = invitation('coordination');
        return h.service.execute('claim', tokens.contributor, {
          ...envelope(`claim-${label}`),
          ...h.session,
          runId: h.older,
          kind: 'coordination',
          coordinationKind: 'bulletin',
          bulletinBatch: wake.bulletinBatch,
          invitationMessageId: wake.messageId,
          processInstanceId: label,
        }) as Promise<Assignment>;
      };
      const complete = (assignment: Assignment) =>
        h.service.execute('coordination_complete', tokens.contributor, {
          ...envelope(`complete-${assignment.assignmentId}`),
          ...h.session,
          runId: h.older,
          assignmentId: assignment.assignmentId,
          processInstanceId: assignment.processInstanceId,
          token: assignment.token,
          coordinationKind: 'bulletin',
          bulletinBatch: assignment.bulletinBatch,
          action: 'no_action',
        });
      const first = await bulletinClaim('completion');
      await complete(first);
      expect(executionState()).toEqual(original);
      const second = await bulletinClaim('recovery');
      const held = metadata().coordination!.assignments.find(
        (row) => row.assignmentId === second.assignmentId,
      )!;
      await h.service.execute('recover', tokens.operator, {
        ...envelope('isolation-recover'),
        runId: h.older,
        assignmentId: second.assignmentId,
        expectedRevision: h.store.getCrewRevision(tenant, h.older),
        expectedLeaseRevision: held.leaseRevision,
        proofKind: 'verified_stop',
        replacementWorkspaceId: held.workspaceId,
        proofEvidenceDigest: hash('coordination process stopped'),
        note: 'Recover coordination only',
      });
      expect(executionState()).toEqual(original);
      const replacement = await bulletinClaim('replacement');
      await complete(replacement);
      expect(executionState()).toEqual(original);
    } finally {
      await h.close();
    }
  });
});
