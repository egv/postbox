import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import type { SharedPactProposeInput } from '../../src/domain/shared';
import { installPactQuestionProjection, pactHarness } from '../helpers/cross-crew-pact-059';
import { tenant, tokens } from '../helpers/shared-026';

const error = (code: string) => expect.objectContaining({ code });

describe.each(['memory', 'sqlite'] as const)('%s real pact API', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  beforeEach(async () => {
    h = await pactHarness(kind);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });
  const metadata = (runId: string) => h.store.getSharedRun(tenant, runId)!;
  const propose = (input = h.proposeInput()) =>
    h.service.execute('pact_propose', tokens.contributor, input) as Promise<CrossCrewPact>;

  it('creates one pact and invitation, accepts it, retires the assignment, and replays original results', async () => {
    const input = h.proposeInput();
    const pact = await propose(input);
    expect(pact).toMatchObject({
      proposerRunId: h.newer,
      targetRunId: h.older,
      state: 'proposed',
      round: 1,
    });
    expect(
      metadata(h.older).coordination!.invitations.filter((row) => row.kind === 'coordination'),
    ).toHaveLength(1);
    expect(await propose(input)).toEqual(pact);
    const assignment = await h.claimResponse(pact);
    const response = h.respondInput(pact, assignment);
    const accepted = await h.service.execute('pact_respond', tokens.contributor, response);
    expect(accepted).toMatchObject({ pactId: pact.pactId, state: 'accepted' });
    expect(
      metadata(h.older).coordination!.assignments.find(
        (row) => row.assignmentId === assignment.assignmentId,
      )?.state,
    ).toBe('completed');
    expect(await h.service.execute('pact_respond', tokens.contributor, response)).toEqual(accepted);
    expect(await propose(input)).toEqual(pact);
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toHaveLength(1);
    for (const runId of [h.older, h.newer]) {
      expect(
        h.store.listTaskDecisions(tenant, runId).filter((row) => row.decisionClass === 'B'),
      ).toHaveLength(1);
      expect(
        metadata(runId).coordination!.invitations.filter((row) => row.kind === 'coordination'),
      ).toHaveLength(runId === h.older ? 1 : 0);
    }
  });

  it('rejects request-ID payload conflicts without creating additional effects', async () => {
    const input = h.proposeInput();
    const pact = await propose(input);
    await expect(
      propose({
        ...input,
        proposal: {
          ...input.proposal,
          terms: { ...input.proposal.terms, reason: 'Changed request' },
        },
      } as SharedPactProposeInput),
    ).rejects.toEqual(error('CONFLICT'));
    const assignment = await h.claimResponse(pact);
    const response = h.respondInput(pact, assignment);
    await h.service.execute('pact_respond', tokens.contributor, response);
    await expect(
      h.service.execute('pact_respond', tokens.contributor, { ...response, action: 'reject' }),
    ).rejects.toEqual(error('CONFLICT'));
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toHaveLength(1);
  });

  it('moves counteroffers to the other participant and replays the original round after acceptance', async () => {
    const pact = await propose();
    const first = await h.claimResponse(pact);
    const counterInput = {
      ...h.respondInput(pact, first, 'counter-offer'),
      action: 'counter',
      proposal: h.proposeInput().proposal,
    };
    const countered = (await h.service.execute(
      'pact_respond',
      tokens.contributor,
      counterInput,
    )) as CrossCrewPact;
    expect(countered).toMatchObject({ pactId: pact.pactId, state: 'countered', round: 2 });
    expect(
      metadata(h.older).coordination!.assignments.find(
        (row) => row.assignmentId === first.assignmentId,
      )?.state,
    ).toBe('completed');
    await expect(
      h.service.execute(
        'pact_respond',
        tokens.contributor,
        h.respondInput(pact, first, 'old-round'),
      ),
    ).rejects.toEqual(error('STALE_ASSIGNMENT'));
    const second = await h.claimResponse(countered, 'claim-round-2');
    expect(second.runId).toBe(h.newer);
    await h.service.execute(
      'pact_respond',
      tokens.contributor,
      h.respondInput(countered, second, 'accept-round-2'),
    );
    expect(await h.service.execute('pact_respond', tokens.contributor, counterInput)).toEqual(
      countered,
    );
    for (const runId of [h.older, h.newer]) {
      expect(
        metadata(runId).coordination!.invitations.filter((row) => row.kind === 'coordination'),
      ).toHaveLength(1);
      expect(h.store.listTaskDecisions(tenant, runId)).toHaveLength(1);
    }
  });

  it('checks credentials, plan permission, Planner role, and pool authority before writes', async () => {
    const input = h.proposeInput();
    await expect(h.service.execute('pact_propose', undefined, input)).rejects.toEqual(
      error('UNAUTHENTICATED'),
    );
    await expect(h.service.execute('pact_propose', tokens.operator, input)).rejects.toEqual(
      error('FORBIDDEN'),
    );
    const credential = h.config.credentials.find((row) => row.id === 'contributor')!;
    const permissions = credential.permissions;
    credential.permissions = ['contribute'];
    await expect(propose(input)).rejects.toEqual(error('FORBIDDEN'));
    credential.permissions = permissions;
    const grant = h.store.getSharedGrant(tenant, 'scope', credential.poolId!)!;
    h.store.putSharedGrant({ ...grant, roles: ['worker', 'reviewer'] });
    await expect(propose(input)).rejects.toEqual(error('FORBIDDEN'));
    h.store.putSharedGrant(grant);
    const scope = h.store.getSharedScope(tenant, 'scope')!;
    h.store.putSharedScope({ ...scope, plannerPoolIds: [] });
    await expect(propose(input)).rejects.toEqual(error('FORBIDDEN'));
    h.store.putSharedScope(scope);
    credential.revokedAt = h.clock.now().toISOString();
    await expect(propose(input)).rejects.toEqual(error('UNAUTHENTICATED'));
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toEqual([]);
  });

  it('fences generation, process, assignment token, and graph revision', async () => {
    const input = h.proposeInput();
    for (const patch of [
      { generation: input.generation + 1 },
      { processInstanceId: 'stale-process' },
      { token: 'x'.repeat(43) },
      { assignmentId: 'foreign-assignment' },
    ])
      await expect(propose({ ...input, ...patch })).rejects.toEqual(error('STALE_ASSIGNMENT'));
    await expect(
      propose({ ...input, expectedRevision: input.expectedRevision + 1 }),
    ).rejects.toEqual(error('STALE_REVISION'));
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toEqual([]);
  });

  it('rejects expired leases and sessions', async () => {
    const input = h.proposeInput();
    const run = metadata(h.newer);
    const assignment = run.coordination!.assignments.find(
      (row) => row.assignmentId === input.assignmentId,
    )!;
    assignment.leaseExpiresAt = h.clock.now().toISOString();
    h.store.putSharedRun(run);
    await expect(propose(input)).rejects.toEqual(error('STALE_ASSIGNMENT'));
    const session = h.store.getSharedSession(tenant, h.session.sessionId)!;
    h.store.putSharedSession({ ...session, status: 'suspect' });
    await expect(propose(input)).rejects.toEqual(error('STALE_ASSIGNMENT'));
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toEqual([]);
  });

  it('rejects stale response authority, even when the response has a durable replay receipt', async () => {
    const pact = await propose();
    const assignment = await h.claimResponse(pact);
    const response = h.respondInput(pact, assignment);
    for (const patch of [
      { generation: response.generation + 1 },
      { processInstanceId: 'foreign-process' },
      { token: 'x'.repeat(43) },
    ])
      await expect(
        h.service.execute('pact_respond', tokens.contributor, { ...response, ...patch }),
      ).rejects.toEqual(error('STALE_ASSIGNMENT'));
    await expect(
      h.service.execute('pact_respond', tokens.contributor, {
        ...response,
        expectedState: 'countered',
        expectedRound: 2,
      }),
    ).rejects.toEqual(error('STALE_ASSIGNMENT'));
    await expect(
      h.service.execute('pact_respond', tokens.contributor, { ...response, runId: h.newer }),
    ).rejects.toEqual(error('STALE_ASSIGNMENT'));
    await h.service.execute('pact_respond', tokens.contributor, response);
    const session = h.store.getSharedSession(tenant, h.session.sessionId)!;
    h.store.putSharedSession({ ...session, generation: session.generation + 1 });
    await expect(h.service.execute('pact_respond', tokens.contributor, response)).rejects.toEqual(
      error('STALE_ASSIGNMENT'),
    );
  });

  it('isolates peers and pacts by scope and tenant', async () => {
    const input = h.proposeInput();
    const target = metadata(h.older);
    h.store.putSharedRun({ ...target, scopeId: 'other-scope' });
    await expect(propose(input)).rejects.toBeDefined();
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toEqual([]);
    h.store.putSharedRun(target);
    const pact = await propose(input);
    const assignment = await h.claimResponse(pact);
    h.store.putCrossCrewPact({ ...pact, tenantId: 'shared:foreign', pactId: 'foreign-pact' });
    await expect(
      h.service.execute('pact_respond', tokens.contributor, {
        ...h.respondInput(pact, assignment),
        pactId: 'foreign-pact',
      }),
    ).rejects.toBeDefined();
    expect(h.store.getCrossCrewPact('shared:foreign', 'scope', 'foreign-pact')?.state).toBe(
      'proposed',
    );
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)?.state).toBe('proposed');
  });

  it('rolls back a cyclic acceptance, including its decision, assignment completion, and request receipt', async () => {
    const input = h.proposeInput();
    const now = h.clock.now().toISOString();
    const dependentTaskId = h.taskId(h.newer, 'schema');
    const upstreamTaskId = h.taskId(h.older, 'schema');
    const pact = await propose({
      ...input,
      proposal: {
        kind: 'sequence',
        terms: {
          reason: 'Wait for schema',
          dependencies: [
            {
              dependentRunId: h.newer,
              dependentTaskId,
              upstreamRunId: h.older,
              upstreamTaskId,
              gitMode: 'wait_only',
            },
          ],
        },
      },
    });
    const assignment = await h.claimResponse(pact);
    const response = h.respondInput(pact, assignment);
    h.store.putCrossCrewDependency({
      tenantId: tenant,
      scopeId: 'scope',
      depId: 'reverse-edge',
      dependentRunId: h.older,
      dependentTaskId: upstreamTaskId,
      upstreamRunId: h.newer,
      upstreamTaskId: dependentTaskId,
      gitMode: 'wait_only',
      state: 'waiting',
      createdAt: now,
      updatedAt: now,
    });
    const before = [metadata(h.older), metadata(h.newer)];
    await expect(h.service.execute('pact_respond', tokens.contributor, response)).rejects.toEqual(
      error('CONFLICT'),
    );
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toEqual(pact);
    expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toHaveLength(1);
    expect([metadata(h.older), metadata(h.newer)]).toEqual(before);
    expect(
      h.store.getSharedRequest(tenant, 'contributor', 'pact_respond', response.requestId),
    ).toBeUndefined();
    for (const runId of [h.older, h.newer])
      expect(h.store.listTaskDecisions(tenant, runId)).toEqual([]);
  });

  it.each(['offline', 'quota paused'] as const)(
    'expires pacts through coordinator observation while the peer is %s',
    async (availability) => {
      const pact = await propose();
      const assignment = await h.claimResponse(pact);
      if (availability === 'offline') {
        const session = h.store.getSharedSession(tenant, h.session.sessionId)!;
        h.store.putSharedSession({ ...session, status: 'suspect' });
      } else {
        const peer = h.store.getCrewRun(tenant, h.older)!;
        h.store.updateCrewRun({
          ...peer,
          state: 'paused',
          summary: { reason: 'provider_quota_hold' },
        });
      }
      h.clock.advanceMs(Date.parse(pact.expiresAt) - h.clock.now().getTime() + 1);
      await h.service.webhooks.runOnce();
      await h.service.webhooks.runOnce();
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toHaveLength(1);
      expect(
        metadata(h.older).coordination!.assignments.find(
          (row) => row.assignmentId === assignment.assignmentId,
        )?.state,
      ).toBe('completed');
      for (const runId of [h.older, h.newer]) {
        expect(h.store.listTaskDecisions(tenant, runId)).toHaveLength(1);
        expect(metadata(runId).questions ?? []).toEqual([]);
      }
    },
  );

  it.each([
    { scopeId: 'scope', failure: 'quarantined participant' },
    { scopeId: 'other-scope', failure: 'quarantined participant' },
    { scopeId: 'scope', failure: 'decision persistence failure' },
    { scopeId: 'other-scope', failure: 'decision persistence failure' },
  ])(
    'keeps observation and unrelated $scopeId timeout transitions progressing after $failure',
    async ({ scopeId, failure }) => {
      const failedPact = await propose();
      const failedAssignment = await h.claimResponse(failedPact);
      const replacements = new Map<string, string>([
        [failedPact.pactId, 'healthy-pact-' + scopeId],
        [h.older, 'healthy-older-' + scopeId],
        [h.newer, 'healthy-newer-' + scopeId],
        ...[h.older, h.newer].flatMap((runId) =>
          h.store.listTasks(runId).map((task) => [task.id, 'healthy-' + task.id] as const),
        ),
      ]);
      const copy = <T>(value: T): T => {
        let json = JSON.stringify(value);
        for (const [before, after] of replacements) json = json.replaceAll(before, after);
        return JSON.parse(json) as T;
      };
      // Independent persisted graphs share the real coordinator/store. Only
      // identity bindings change; all timeout policy and scheduling remain real.
      for (const runId of [h.older, h.newer]) {
        h.store.insertCrewRun(copy(h.store.getCrewRun(tenant, runId)!));
        for (const task of h.store.listTasks(runId)) h.store.insertTask(copy(task));
        const run = copy(metadata(runId));
        run.scopeId = scopeId;
        run.coordination!.assignments = [];
        run.coordination!.invitations = [];
        run.coordination!.quarantines = [];
        run.memberIdentities = [];
        h.store.putSharedRun(run);
      }
      const healthyPact = { ...copy(failedPact), scopeId };
      h.store.putCrossCrewPact(healthyPact);
      let repair: () => void;
      if (failure === 'quarantined participant') {
        const quarantined = metadata(h.older);
        quarantined.reconciliation = { blocked: 'repository_revoked', decisions: {} };
        h.store.putSharedRun(quarantined);
        repair = () => {
          const current = metadata(h.older);
          delete current.reconciliation;
          h.store.putSharedRun(current);
        };
      } else {
        const insert = h.store.insertTaskDecision.bind(h.store);
        const fault = vi.spyOn(h.store, 'insertTaskDecision').mockImplementation((decision) => {
          insert(decision);
          if (decision.crewRunId === h.newer) throw new Error('forced decision write failure');
        });
        repair = () => fault.mockRestore();
      }
      const heldTasks = h.store.listTasks(h.newer);
      const holds = metadata(h.newer).pactHolds;
      const failedInvitations = metadata(h.older).coordination!.invitations;
      h.clock.advanceMs(Date.parse(failedPact.expiresAt) - h.clock.now().getTime() + 1);

      for (let pass = 0; pass < 2; pass++) {
        await expect(h.service.webhooks.runOnce()).resolves.toBeUndefined();
        expect(h.store.getSharedSession(tenant, h.session.sessionId)?.status).toBe('suspect');
        expect(
          metadata(h.older).coordination!.assignments.find(
            (row) => row.assignmentId === failedAssignment.assignmentId,
          )?.state,
        ).toBe('suspect');
        expect(h.store.getCrossCrewPact(tenant, 'scope', failedPact.pactId)).toEqual(failedPact);
        expect(h.store.listTasks(h.newer)).toEqual(heldTasks);
        expect(metadata(h.newer).pactHolds).toEqual(holds);
        expect(metadata(h.older).coordination!.invitations).toEqual(failedInvitations);
        for (const runId of [h.older, h.newer])
          expect(h.store.listTaskDecisions(tenant, runId)).toEqual([]);
        expect(h.store.getCrossCrewPact(tenant, scopeId, healthyPact.pactId)).toMatchObject({
          state: 'accepted',
          kind: 'sequence',
        });
        expect(h.store.listCrossCrewDependencies(tenant, scopeId)).toHaveLength(1);
        expect(
          h.store.listCrossCrewDependencies(tenant, 'scope', { dependentRunId: h.newer }),
        ).toEqual([]);
        for (const runId of [healthyPact.proposerRunId, healthyPact.targetRunId])
          expect(h.store.listTaskDecisions(tenant, runId)).toHaveLength(1);
      }

      repair();
      await h.service.webhooks.runOnce();
      await h.service.webhooks.runOnce();
      expect(h.store.getCrossCrewPact(tenant, 'scope', failedPact.pactId)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expect(
        h.store.listCrossCrewDependencies(tenant, 'scope', { dependentRunId: h.newer }),
      ).toHaveLength(1);
      expect(
        h.store.listCrossCrewDependencies(tenant, scopeId, {
          dependentRunId: healthyPact.proposerRunId,
        }),
      ).toHaveLength(1);
      for (const runId of [h.older, h.newer, healthyPact.proposerRunId, healthyPact.targetRunId])
        expect(h.store.listTaskDecisions(tenant, runId)).toHaveLength(1);
    },
  );

  it('projects one explicit owner question with both parents and needs-author on repeated escalation', async () => {
    const { comments, labels } = installPactQuestionProjection(h.config);
    const pact = await propose();
    const assignment = await h.claimResponse(pact);
    const response = {
      ...h.respondInput(pact, assignment),
      action: 'escalate',
      escalation: {
        reason: 'Parents disagree',
        reasonCategory: 'architecture_or_schema_boundary',
        question: 'Which schema should both crews use?',
        impactedBoundary: 'Shared billing schema',
      },
    };
    const result = await h.service.execute('pact_respond', tokens.contributor, response);
    expect(result).toMatchObject({ state: 'escalated' });
    for (let retry = 0; retry < 3; retry++)
      expect(await h.service.execute('pact_respond', tokens.contributor, response)).toEqual(result);
    const owner = metadata(h.newer);
    expect(owner.questions).toHaveLength(1);
    expect(owner.projection!.intents.filter((row) => row.kind === 'question')).toHaveLength(1);
    const question = owner.questions![0]!;
    expect(question.questionCommentId).toBeDefined();
    const projected = comments.filter((row) => row.id === question.questionCommentId);
    expect(projected).toHaveLength(1);
    for (const runId of [h.older, h.newer]) {
      expect(metadata(runId).ownerNeeded).toBe(true);
      expect(projected[0]!.body).toContain(`#${metadata(runId).projection!.parentIssueNumber}`);
    }
    expect(labels.get(owner.projection!.parentIssueNumber)).toContain('needs-author');
    expect(
      comments.filter(
        (row) =>
          row.body.includes('Which schema should both crews use?') &&
          !row.body.includes(':dashboard'),
      ),
    ).toHaveLength(1);
  });
});
