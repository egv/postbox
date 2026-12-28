import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { wouldCreateCrossCrewCycle, type CrossCrewPact } from '../../src/domain/cross-crew';
import type { SharedPactProposeInput } from '../../src/domain/shared';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, scopeInput, tenant, tokens } from '../helpers/shared-026';

type FallbackTrigger = 'timeout' | 'expired response' | 'round-2 impasse';
const triggers: FallbackTrigger[] = ['timeout', 'expired response', 'round-2 impasse'];

describe.each(['memory', 'sqlite'] as const)('%s bounded pact timeout scheduling', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  beforeEach(async () => {
    h = await pactHarness(kind);
    await h.service.execute('scope_put', tokens.operator, {
      ...scopeInput('short-pact-timeout'),
      expectedRevision: 1,
      pactTimeoutSeconds: 1,
    });
  });
  afterEach(async () => {
    await h?.close();
  });
  const metadata = (runId: string) => h.store.getSharedRun(tenant, runId)!;
  const invites = (runId: string) => metadata(runId).coordination!.invitations;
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
  const olderProposal = (
    requestId = 'older-proposes-to-newer',
    proposal: SharedPactProposeInput['proposal'] = {
      kind: 'shared_contract',
      terms: { reason: 'One billing contract', contracts: ['API.v2'] },
    },
  ): SharedPactProposeInput => ({
    ...h.proposeInput(requestId),
    runId: h.older,
    targetRunId: h.newer,
    assignmentId: h.olderAssignment.assignmentId,
    token: h.olderAssignment.token,
    processInstanceId: h.olderAssignment.processInstanceId,
    expectedRevision: h.store.getCrewRevision(tenant, h.older),
    proposal,
  });
  const propose = (input: SharedPactProposeInput) =>
    h.service.execute('pact_propose', tokens.contributor, input) as Promise<CrossCrewPact>;
  const claimWork = (invitationMessageId: string, requestId: string) =>
    h.service.execute('claim', tokens.contributor, {
      ...envelope(requestId),
      ...h.session,
      runId: h.newer,
      kind: 'work',
      taskId: h.taskId(h.newer),
      expectedAttempt: 0,
      invitationMessageId,
      processInstanceId: 'newer-worker-process',
    });

  async function resolve(pact: CrossCrewPact, trigger: FallbackTrigger) {
    if (trigger === 'timeout') {
      h.clock.advanceMs(1000);
      await h.service.webhooks.runOnce();
      return;
    }
    const first = await h.claimResponse(pact, 'claim-round-1-' + pact.pactId);
    if (trigger === 'expired response') {
      h.clock.advanceMs(1000);
      await h.service.execute(
        'pact_respond',
        tokens.contributor,
        h.respondInput(pact, first, 'expired-accept'),
      );
      return;
    }
    const countered = (await h.service.execute('pact_respond', tokens.contributor, {
      ...h.respondInput(pact, first, 'counter-offer'),
      action: 'counter',
      proposal: h.proposeInput().proposal,
    })) as CrossCrewPact;
    const second = await h.claimResponse(countered, 'claim-round-2');
    await h.service.execute('pact_respond', tokens.contributor, {
      ...h.respondInput(countered, second, 'reject-round-2'),
      action: 'reject',
    });
  }
  function expectSequence(pactId: string) {
    const dependency = {
      dependentRunId: h.newer,
      dependentTaskId: h.taskId(h.newer),
      upstreamRunId: h.older,
      gitMode: 'rebase_onto_peer',
    };
    expect(h.store.getCrossCrewPact(tenant, 'scope', pactId)).toMatchObject({
      state: 'accepted',
      kind: 'sequence',
      terms: { dependencies: [dependency] },
    });
    const ledger = h.store.listCrossCrewDependencies(tenant, 'scope');
    expect(ledger.filter((row) => row.state !== 'cancelled')).toEqual([
      expect.objectContaining({ ...dependency, state: 'waiting' }),
    ]);
    expect(
      wouldCreateCrossCrewCycle({
        tenantId: tenant,
        scopeId: 'scope',
        existing: ledger,
        proposed: [],
      }),
    ).toBe(false);
    expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('ready');
    expect(h.store.getTask(tenant, h.taskId(h.newer))?.state).toBe('blocked');
    expect(metadata(h.older).waitReason).toBe('none');
    // Independent work remains runnable while the overlapping task waits.
    expect(h.store.getTask(tenant, h.taskId(h.newer, 'independent'))?.state).toBe('ready');
    expect(metadata(h.newer).waitReason).toBe('none');
    for (const runId of [h.older, h.newer]) {
      expect(
        invites(runId).some((row) => row.kind === 'coordination' && row.state === 'active'),
      ).toBe(false);
      expect(
        invites(runId).some(
          (row) => row.kind === 'work' && row.taskId === h.taskId(runId) && row.state === 'active',
        ),
      ).toBe(runId === h.older);
    }
  }
  async function expectStableAfterRestart(pactId: string) {
    const ledger = h.store.listCrossCrewDependencies(tenant, 'scope');
    h.restart();
    await h.service.webhooks.runOnce();
    await inbox();
    await h.service.webhooks.runOnce();
    await inbox();
    expectSequence(pactId);
    expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(ledger);
  }
  it.each(triggers)(
    'reserves newer target work before an older proposal reaches %s',
    async (trigger) => {
      const workInvitation = invites(h.newer).find(
        (row) => row.kind === 'work' && row.taskId === h.taskId(h.newer) && row.state === 'active',
      )!;
      const pact = await propose(olderProposal());
      expect(Date.parse(pact.expiresAt)).toBe(h.clock.now().getTime() + 1000);
      for (const runId of [h.older, h.newer])
        expect(h.store.getTask(tenant, h.taskId(runId))?.state).toBe('blocked');
      expect(
        invites(h.newer).find((row) => row.messageId === workInvitation.messageId)?.state,
      ).toBe('retired');
      await expect(
        claimWork(workInvitation.messageId, 'stale-worker-before-restart'),
      ).rejects.toEqual(expect.objectContaining({ code: 'STALE_ASSIGNMENT' }));
      h.restart();
      await expect(
        claimWork(workInvitation.messageId, 'stale-worker-after-restart'),
      ).rejects.toEqual(expect.objectContaining({ code: 'STALE_ASSIGNMENT' }));
      await resolve(pact, trigger);
      expectSequence(pact.pactId);
      await expectStableAfterRestart(pact.pactId);
    },
  );
  it.each(triggers)(
    'resolves a public reverse-sequence history without deadlock on %s',
    async (trigger) => {
      const reversePact = await propose(
        olderProposal('reverse-sequence-proposal', {
          kind: 'sequence',
          terms: {
            reason: 'The older run initially waits for the newer schema',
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
        }),
      );
      const assignment = await h.claimResponse(reversePact, 'claim-reverse-sequence');
      await h.service.execute(
        'pact_respond',
        tokens.contributor,
        h.respondInput(reversePact, assignment, 'accept-reverse-sequence'),
      );
      const reverseEdge = h.store.listCrossCrewDependencies(tenant, 'scope')[0]!;
      expect(reverseEdge).toMatchObject({
        dependentRunId: h.older,
        upstreamRunId: h.newer,
        state: 'waiting',
      });
      expect(h.store.getTask(tenant, h.taskId(h.older))?.state).toBe('blocked');
      expect(h.store.getTask(tenant, h.taskId(h.newer))?.state).toBe('ready');
      const pact = await propose(h.proposeInput('overlapping-newer-proposal'));
      expect(h.store.getTask(tenant, h.taskId(h.newer))?.state).toBe('blocked');
      await resolve(pact, trigger);
      expectSequence(pact.pactId);
      expect(h.store.getCrossCrewDependency(tenant, 'scope', reverseEdge.depId)).toMatchObject({
        state: 'cancelled',
      });
      expect(h.store.getCrossCrewPact(tenant, 'scope', reversePact.pactId)).toMatchObject({
        state: 'superseded',
      });
      await expectStableAfterRestart(pact.pactId);
    },
  );
  it('rejects an older proposal while newer overlapping work is active without disturbing its owner', async () => {
    const workInvitation = invites(h.newer).find(
      (row) => row.kind === 'work' && row.taskId === h.taskId(h.newer) && row.state === 'active',
    )!;
    const worker = (await claimWork(workInvitation.messageId, 'newer-worker-claim')) as {
      assignmentId: string;
    };
    const before = [metadata(h.older), metadata(h.newer)];
    const taskBefore = h.store.getTask(tenant, h.taskId(h.newer));
    const assignmentBefore = metadata(h.newer).coordination!.assignments.find(
      (row) => row.assignmentId === worker.assignmentId,
    );
    await expect(propose(olderProposal())).rejects.toEqual(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(h.store.getTask(tenant, h.taskId(h.newer))).toEqual(taskBefore);
    expect(
      metadata(h.newer).coordination!.assignments.find(
        (row) => row.assignmentId === worker.assignmentId,
      ),
    ).toEqual(assignmentBefore);
    expect([metadata(h.older), metadata(h.newer)]).toEqual(before);
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toEqual([]);
    expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([]);
    expect(
      h.store.getSharedRequest(tenant, 'contributor', 'pact_propose', 'older-proposes-to-newer'),
    ).toBeUndefined();
  });
});
