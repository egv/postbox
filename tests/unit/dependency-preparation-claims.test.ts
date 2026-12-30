import { afterEach, describe, expect, it } from 'vitest';
import type { CrossCrewDependency } from '../../src/domain/cross-crew';
import type { SharedInvitationRecord } from '../../src/domain/shared';
import type { SharedPlacement } from '../../src/services/shared/shared-placement';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, hash, tenant, tokens } from '../helpers/shared-026';

let h: Awaited<ReturnType<typeof pactHarness>>;
afterEach(async () => h?.close());

async function fixture(
  kind: 'review' | 'qa',
  gitMode: 'wait_only' | 'rebase_onto_peer',
  state: 'satisfied' | 'waiting' = 'satisfied',
) {
  h = await pactHarness();
  h.config.artifactOrigins = ['https://artifacts.example.test'];
  const taskId = h.taskId(h.newer);
  const metadata = h.store.getSharedRun(tenant, h.newer)!;
  const now = h.clock.now().toISOString();
  const sourceDigest = hash('candidate');
  const checksDigest = hash('checks');
  const sha = 'a'.repeat(40);
  const scope = h.store.getSharedScope(tenant, 'scope')!;
  const credential = h.config.credentials.find((entry) => entry.id === 'contributor')!;
  credential.roles = [...credential.roles, 'qa'];
  const session = h.store.getSharedSession(tenant, h.session.sessionId)!;
  session.roles = [...session.roles, 'qa'];
  h.store.putSharedSession(session);
  const grant = h.store.getSharedGrant(tenant, 'scope', 'pool-a')!;
  h.store.putSharedGrant({ ...grant, roles: [...grant.roles, 'qa'] });
  const invitation: SharedInvitationRecord = {
    messageId: 'preparation-claim',
    mailboxActorId: metadata.coordination!.coordinatorActorId,
    kind,
    state: 'active',
    attempt: 0,
    eligibilityGeneration: ++metadata.coordination!.invitationGeneration,
    ...(kind === 'review'
      ? { taskId, sourceDigest, checksDigest }
      : { reviewedIntegrationSha: sha }),
  };
  if (kind === 'review') {
    h.store.updateTask({ ...h.store.getTask(tenant, taskId)!, state: 'completed' });
    metadata.coordination!.assignments.push({
      ...metadata.coordination!.assignments[0]!,
      assignmentId: 'producer',
      kind: 'work',
      taskId,
      attempt: 0,
      state: 'completed',
      userId: 'distinct-producer',
      memberId: 'producer-member',
    });
    metadata.coordination!.outcomes.push({
      taskId,
      attempt: 0,
      assignmentId: 'producer',
      outcome: 'completed',
      sourceDigest,
      evidenceDigest: checksDigest,
      checksDigest,
      checks: [{ name: 'test', status: 'pass', evidenceDigest: checksDigest }],
      artifacts: [
        {
          kind: 'source',
          uri: 'https://artifacts.example.test/source',
          digest: sourceDigest,
          shareWithTaskIds: [taskId],
        },
        {
          kind: 'evidence',
          uri: 'https://artifacts.example.test/evidence',
          digest: checksDigest,
          shareWithTaskIds: [taskId],
        },
      ],
      completedAt: now,
    });
  } else {
    metadata.qaState = 'in_qa';
    metadata.qaAttempt = 0;
    metadata.reviewedIntegrationSha = sha;
  }
  metadata.coordination!.invitations.push(invitation);
  h.store.putSharedRun(metadata);
  const dependency: CrossCrewDependency = {
    depId: 'dependency',
    tenantId: tenant,
    scopeId: 'scope',
    dependentRunId: h.newer,
    dependentTaskId: taskId,
    upstreamRunId: h.older,
    state,
    gitMode,
    ...(state === 'satisfied' ? { satisfiedSha: sha } : {}),
    createdAt: now,
    updatedAt: now,
  };
  h.store.putCrossCrewDependency(dependency);
  h.restart();
  const placement = (h.service as unknown as { placement: SharedPlacement }).placement;
  const eligible = () =>
    placement.eligible(
      credential,
      session,
      scope,
      h.store.getSharedRun(tenant, h.newer)!,
      invitation,
    );
  const claim = () =>
    h.service.execute('claim', tokens.contributor, {
      ...envelope('claim-preparation'),
      ...h.session,
      kind,
      runId: h.newer,
      expectedAttempt: 0,
      invitationMessageId: invitation.messageId,
      processInstanceId: 'preparation-process',
      ...(kind === 'review'
        ? { taskId, expectedSourceDigest: sourceDigest }
        : { expectedIntegrationSha: sha }),
    });
  return { eligible, claim, dependency, metadata };
}

describe('dependency preparation at review and QA claim authority', () => {
  it.each(['review', 'qa'] as const)(
    'retains the %s invitation but rejects a claim before preparation',
    async (kind) => {
      const f = await fixture(kind, 'rebase_onto_peer');
      expect(f.eligible()).toBe(true);
      await expect(f.claim()).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
      const metadata = h.store.getSharedRun(tenant, h.newer)!;
      metadata.gitPreparations = [
        {
          dependencyId: f.dependency.depId,
          satisfiedSha: f.dependency.satisfiedSha!,
          expectedIntegrationSha: 'b'.repeat(40),
          preparedSha: 'c'.repeat(40),
          state: 'confirmed',
          updatedAt: h.clock.now().toISOString(),
        },
      ];
      h.store.putSharedRun(metadata);
      await expect(f.claim()).resolves.toMatchObject({ kind, runId: h.newer });
    },
  );

  it.each(['review', 'qa'] as const)('preserves satisfied wait_only %s admission', async (kind) => {
    const f = await fixture(kind, 'wait_only');
    expect(f.eligible()).toBe(true);
    await expect(f.claim()).resolves.toMatchObject({ kind });
  });

  it('preserves prior review behavior for an unsatisfied peer dependency', async () => {
    const f = await fixture('review', 'rebase_onto_peer', 'waiting');
    expect(f.eligible()).toBe(true);
    await expect(f.claim()).resolves.toMatchObject({ kind: 'review' });
  });

  it('keeps waiting QA dependencies ineligible', async () => {
    const f = await fixture('qa', 'wait_only', 'waiting');
    expect(f.eligible()).toBe(false);
    await expect(f.claim()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
