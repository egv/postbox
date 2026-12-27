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
      if (state === 'completed') {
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
      }
      const before = h.store.getTask(tenant, overlap);
      const assignmentBefore = metadata(h.newer).coordination!.assignments.find(
        (row) => row.assignmentId === worker.assignmentId,
      );
      h.clock.advanceMs(1000);
      await h.service.webhooks.runOnce();
      await inbox();
      expect(pact()).toMatchObject({
        pactId: proposed.pactId,
        state: 'superseded',
        terms: proposed.terms,
      });
      expect(h.store.getTask(tenant, overlap)).toEqual(before);
      expect(
        metadata(h.newer).coordination!.assignments.find(
          (row) => row.assignmentId === worker.assignmentId,
        ),
      ).toEqual(assignmentBefore);
      expect(metadata(h.older).waitReason).toBe('none');
      expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('ready');
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([]);
      expect(invites(h.newer).find((row) => row.messageId === coordination.messageId)?.state).toBe(
        'retired',
      );
      await h.service.webhooks.runOnce();
      await inbox();
      expect(pact()).toMatchObject({ state: 'superseded' });
    },
  );
});
