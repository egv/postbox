import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrossCrewPact } from '../../src/domain/cross-crew';
import type { SharedCredential } from '../../src/domain/shared';
import type { BlackboardRunSource } from '../../src/services/cross-crew';
import type { CrossCrewPactRun } from '../../src/services/cross-crew-pacts';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import {
  envelope,
  grantInput,
  hash,
  registerInput,
  scopeInput,
  tenant,
  tokens,
} from '../helpers/shared-026';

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

  it('resolves timeout fallback for a stopped proposer after its peer PR closed', async () => {
    await h.service.execute('scope_put', tokens.operator, {
      ...scopeInput('closed-peer-timeout'),
      expectedRevision: 1,
      pactTimeoutSeconds: 1,
    });
    const proposed = (await h.service.execute(
      'pact_propose',
      tokens.contributor,
      h.proposeInput('stopped-proposer'),
    )) as CrossCrewPact;
    const now = h.clock.now().toISOString();
    h.store.putSharedRun({
      ...metadata(h.older),
      stage: 'delivered',
      deliveryPr: {
        runId: h.older,
        prNumber: 42,
        prUrl: 'https://github.com/owner/repo/pull/42',
        headBranch: `postbox/run-${h.older}`,
        headSha: 'a'.repeat(40),
        baseBranch: 'main',
        updatedAt: now,
        closedAt: now,
      },
    });
    h.store.updateCrewRun({
      ...h.store.getCrewRun(tenant, h.older)!,
      state: 'done',
      updatedAt: now,
    });
    h.store.updateCrewRun({
      ...h.store.getCrewRun(tenant, h.newer)!,
      state: 'stopped',
      updatedAt: now,
    });
    const stopped = metadata(h.newer);
    for (const invitation of stopped.coordination!.invitations) invitation.state = 'retired';
    h.store.putSharedRun(stopped);
    const tasks = h.store.listTasks(h.newer);
    const invitations = invites(h.newer);
    expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([]);

    h.clock.advanceMs(1000);
    await h.service.webhooks.runOnce();
    expect(pact()).toMatchObject({ pactId: proposed.pactId, state: 'accepted', kind: 'sequence' });
    expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([
      expect.objectContaining({
        dependentRunId: h.newer,
        dependentTaskId: h.taskId(h.newer),
        upstreamRunId: h.older,
        gitMode: 'rebase_onto_peer',
        state: 'upstream_failed',
        updatedAt: h.clock.now().toISOString(),
      }),
    ]);
    expect(h.store.getCrewRun(tenant, h.newer)!.state).toBe('stopped');
    expect(h.store.listTasks(h.newer)).toEqual(tasks);
    expect(invites(h.newer)).toEqual(invitations);
    expect(metadata(h.older).deliveryPr).toMatchObject({ closedAt: now, updatedAt: now });

    const ledger = h.store.listCrossCrewDependencies(tenant, 'scope');
    const resolvedPact = pact();
    h.clock.advanceMs(1000);
    await h.service.webhooks.runOnce();
    expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(ledger);
    expect(pact()).toEqual(resolvedPact);
    expect(h.store.listTasks(h.newer)).toEqual(tasks);
    expect(invites(h.newer)).toEqual(invitations);

    const planning = h.service as unknown as {
      crossCrewRunSources(scopeId: string): BlackboardRunSource[];
    };
    expect(planning.crossCrewRunSources('scope').map(({ runId }) => runId)).toEqual(
      expect.arrayContaining([h.older, h.newer]),
    );
    h.clock.advanceMs(24 * 60 * 60 * 1000);
    expect(planning.crossCrewRunSources('scope')).toEqual([]);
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

  it('supersedes a historical pact with a quarantined third participant during fallback', async () => {
    await h.service.execute('scope_put', tokens.operator, {
      ...scopeInput('quarantined-third-timeout'),
      expectedRevision: 1,
      pactTimeoutSeconds: 1,
    });
    h.clock.advanceMs(1000);
    const { runId: third } = (await h.service.execute('admit', tokens.operator, {
      ...envelope('admit-third'),
      scopeId: 'scope',
      parentIssueId: '32',
      parentIssueNumber: 32,
    })) as { runId: string };
    const thirdPlanner = await h.claim(h.claimInput(third, 'claim-third'));
    await h.plan(thirdPlanner);
    const thirdMetadata = metadata(third) as CrossCrewPactRun;
    thirdMetadata.taskLabels[h.taskId(third)]!.territory = ['src/common'];
    thirdMetadata.taskLabels[h.taskId(third)]!.contracts = ['API.v1'];
    h.store.putSharedRun(thirdMetadata);
    for (const planner of [thirdPlanner, h.newerAssignment])
      await h.service.execute('lease_renew', tokens.contributor, {
        ...envelope(`park-${planner.runId}`),
        ...h.session,
        runId: planner.runId,
        assignmentId: planner.assignmentId,
        token: planner.token,
        processInstanceId: planner.processInstanceId,
        kind: 'planning',
        planningAttempt: planner.planningAttempt,
        expectedLeaseRevision: planner.leaseRevision,
        renewSequence: 1,
        progressSequence: 0,
        processState: 'waiting',
      });
    const acceptWait = async (
      planner: typeof h.olderAssignment,
      targetRunId: string,
      requestId: string,
    ) => {
      const proposed = (await h.service.execute('pact_propose', tokens.contributor, {
        ...envelope(requestId),
        ...h.session,
        runId: planner.runId,
        assignmentId: planner.assignmentId,
        token: planner.token,
        processInstanceId: planner.processInstanceId,
        expectedRevision: h.store.getCrewRevision(tenant, planner.runId),
        targetRunId,
        proposal: {
          kind: 'sequence',
          terms: {
            reason: 'Consume the peer schema before overlapping work',
            dependencies: [
              {
                dependentRunId: planner.runId,
                dependentTaskId: h.taskId(planner.runId),
                upstreamRunId: targetRunId,
                gitMode: 'wait_only',
              },
            ],
          },
        },
      })) as CrossCrewPact;
      const responder = await h.claimResponse(proposed, `claim-${requestId}`);
      return (await h.service.execute(
        'pact_respond',
        tokens.contributor,
        h.respondInput(proposed, responder, `accept-${requestId}`),
      )) as CrossCrewPact;
    };
    const ac = await acceptWait(h.olderAssignment, third, 'a-c');
    const cb = await acceptWait(thirdPlanner, h.newer, 'c-b');
    const ab = (await h.service.execute(
      'pact_propose',
      tokens.contributor,
      h.proposeInput('a-b-fallback'),
    )) as CrossCrewPact;

    const getIssue = h.config.github!.getIssue;
    h.config.github!.getIssue = async (scope, number) => ({
      ...(await getIssue(scope, number)),
      labels: number === 32 ? [] : ['crew'],
    });
    await h.service.execute('reconcile', tokens.operator, {
      ...envelope('quarantine-third'),
      runId: third,
    });
    const quarantined = metadata(third);
    const thirdTasks = h.store.listTasks(third);
    expect(quarantined.reconciliation?.blocked).toBe('opted_out');
    expect(quarantined.coordination!.quarantines).not.toEqual([]);
    expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('blocked');

    h.clock.advanceMs(1000);
    await h.service.webhooks.runOnce();
    expect(h.store.getCrossCrewPact(tenant, 'scope', ab.pactId)).toMatchObject({
      state: 'accepted',
      kind: 'sequence',
    });
    expect(h.store.getCrossCrewPact(tenant, 'scope', ac.pactId)!.state).toBe('superseded');
    expect(h.store.getCrossCrewPact(tenant, 'scope', cb.pactId)).toEqual(cb);
    expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dependentRunId: h.older,
          upstreamRunId: third,
          state: 'cancelled',
        }),
        expect.objectContaining({
          dependentRunId: third,
          upstreamRunId: h.newer,
          state: 'waiting',
        }),
        expect.objectContaining({
          dependentRunId: h.newer,
          upstreamRunId: h.older,
          gitMode: 'rebase_onto_peer',
          state: 'waiting',
        }),
      ]),
    );
    expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('ready');
    expect(h.store.getTask(tenant, h.taskId(h.newer))!.state).toBe('blocked');
    expect(metadata(third).reconciliation).toEqual(quarantined.reconciliation);
    expect(metadata(third).projectionState).toBe('blocked');
    expect(metadata(third).coordination).toEqual(quarantined.coordination);
    expect(h.store.listTasks(third)).toEqual(thirdTasks);
    const ledger = h.store.listCrossCrewDependencies(tenant, 'scope');
    h.restart();
    await h.service.webhooks.runOnce();
    expect(h.store.getCrossCrewPact(tenant, 'scope', ab.pactId)!.state).toBe('accepted');
    expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(ledger);
    expect(metadata(third).reconciliation).toEqual(quarantined.reconciliation);
  });

  it('retains a superseded fallback hold until its overlapping worker releases ownership', async () => {
    await h.service.execute('scope_put', tokens.operator, {
      ...scopeInput('three-run-timeout'),
      expectedRevision: 1,
      pactTimeoutSeconds: 1,
    });
    h.clock.advanceMs(1000);
    const { runId: third } = (await h.service.execute('admit', tokens.operator, {
      ...envelope('admit-third'),
      scopeId: 'scope',
      parentIssueId: '32',
      parentIssueNumber: 32,
    })) as { runId: string };
    const thirdPlanner = await h.claim(h.claimInput(third, 'claim-third'));
    await h.plan(thirdPlanner);
    await h.service.execute('lease_renew', tokens.contributor, {
      ...envelope('park-third-planner'),
      ...h.session,
      runId: third,
      assignmentId: thirdPlanner.assignmentId,
      token: thirdPlanner.token,
      processInstanceId: thirdPlanner.processInstanceId,
      kind: 'planning',
      planningAttempt: thirdPlanner.planningAttempt,
      expectedLeaseRevision: thirdPlanner.leaseRevision,
      renewSequence: 1,
      progressSequence: 0,
      processState: 'waiting',
    });
    // Distinct overlaps: A/B share X, A/C share Y, and B/C share Z.
    for (const [runId, schema, independent] of [
      [h.older, 'x', 'y'],
      [h.newer, 'x', 'z'],
      [third, 'y', 'z'],
    ] as const) {
      const record = metadata(runId) as CrossCrewPactRun;
      for (const [key, territory] of [
        ['schema', schema],
        ['independent', independent],
      ] as const) {
        const label = record.taskLabels[h.taskId(runId, key)]!;
        label.territory = [`src/common/${territory}`];
        label.contracts = [];
      }
      h.store.putSharedRun(record);
    }
    const workerCredential: SharedCredential = {
      ...h.config.credentials.find((row) => row.id === 'contributor')!,
      id: 'other',
      tokenHash: hash(tokens.other),
      userId: 'worker',
      poolId: 'pool-b',
      roles: ['worker'],
      permissions: ['contribute'],
      workspaces: [{ id: 'pool-b-worker', repositoryId: '20', isolation: 'isolated' as const }],
    };
    h.config.credentials.push(workerCredential);
    await h.service.execute('grant_put', tokens.other, {
      ...grantInput('worker-grant'),
      poolId: 'pool-b',
      roles: workerCredential.roles,
      workspaces: workerCredential.workspaces,
    });
    const workerSession = (await h.service.execute('host_register', tokens.other, {
      ...registerInput('worker-register'),
      hostId: 'worker-host',
      roles: workerCredential.roles,
      workspaceIds: workerCredential.workspaces.map(({ id }) => id),
    })) as { sessionId: string; generation: number };
    const proposePair = async (
      assignment: typeof h.olderAssignment,
      targetRunId: string,
      requestId: string,
      proposal: ReturnType<typeof h.proposeInput>['proposal'],
    ) =>
      (await h.service.execute('pact_propose', tokens.contributor, {
        ...envelope(requestId),
        ...h.session,
        runId: assignment.runId,
        assignmentId: assignment.assignmentId,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        expectedRevision: h.store.getCrewRevision(tenant, assignment.runId),
        targetRunId,
        proposal,
      })) as CrossCrewPact;
    const sharedContract = {
      kind: 'shared_contract' as const,
      terms: { reason: 'Coordinate the shared implementation', contracts: ['API.v2'] },
    };
    const oldWorkInvitation = invites(h.older).find(
      (row) => row.kind === 'work' && row.taskId === h.taskId(h.older) && row.state === 'active',
    )!;
    const ab = await proposePair(h.olderAssignment, h.newer, 'propose-a-b', sharedContract);
    const workInvitation = invites(h.newer).find(
      (row) => row.kind === 'work' && row.taskId === h.taskId(h.newer) && row.state === 'active',
    )!;
    const worker = (await h.service.execute('claim', tokens.other, {
      ...envelope('claim-b-x'),
      sessionId: workerSession.sessionId,
      generation: workerSession.generation,
      runId: h.newer,
      kind: 'work',
      taskId: h.taskId(h.newer),
      expectedAttempt: 0,
      invitationMessageId: workInvitation.messageId,
      processInstanceId: 'worker-b-x',
    })) as { assignmentId: string; token: string; processInstanceId: string };
    h.clock.advanceMs(1000);
    await h.service.webhooks.runOnce();
    expect(h.store.getCrossCrewPact(tenant, 'scope', ab.pactId)).toMatchObject({
      state: 'accepted',
      kind: 'sequence',
    });
    expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('blocked');

    const ac = await proposePair(h.olderAssignment, third, 'propose-a-c', {
      kind: 'sequence',
      terms: {
        reason: 'Consume C before starting Y',
        dependencies: [
          {
            dependentRunId: h.older,
            dependentTaskId: h.taskId(h.older, 'independent'),
            upstreamRunId: third,
            gitMode: 'wait_only',
          },
        ],
      },
    });
    const responder = await h.claimResponse(ac, 'claim-a-c');
    await h.service.execute(
      'pact_respond',
      tokens.contributor,
      h.respondInput(ac, responder, 'accept-a-c'),
    );
    const bc = await proposePair(h.newerAssignment, third, 'propose-b-c', sharedContract);
    const taskBefore = h.store.getTask(tenant, h.taskId(h.newer));
    const assignmentBefore = metadata(h.newer).coordination!.assignments.find(
      (row) => row.assignmentId === worker.assignmentId,
    );
    h.clock.advanceMs(1000);
    await h.service.webhooks.runOnce();
    expect(h.store.getCrossCrewPact(tenant, 'scope', bc.pactId)).toMatchObject({
      state: 'accepted',
      kind: 'sequence',
    });
    expect(h.store.getCrossCrewPact(tenant, 'scope', ab.pactId)!.state).toBe('superseded');
    expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dependentRunId: h.newer,
          upstreamRunId: h.older,
          state: 'cancelled',
        }),
        expect.objectContaining({
          dependentRunId: h.older,
          upstreamRunId: third,
          state: 'waiting',
        }),
        expect.objectContaining({
          dependentRunId: third,
          upstreamRunId: h.newer,
          state: 'waiting',
        }),
      ]),
    );
    h.restart();
    await h.service.webhooks.runOnce();
    await inbox();
    expect(h.store.getTask(tenant, h.taskId(h.newer))).toEqual(taskBefore);
    expect(
      metadata(h.newer).coordination!.assignments.find(
        (row) => row.assignmentId === worker.assignmentId,
      ),
    ).toEqual(assignmentBefore);
    expect((metadata(h.older) as CrossCrewPactRun).pactFallbacks?.[ab.pactId]).toEqual([
      h.taskId(h.older),
    ]);
    expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('blocked');
    expect(
      invites(h.older).filter(
        (row) => row.kind === 'work' && row.taskId === h.taskId(h.older) && row.state === 'active',
      ),
    ).toEqual([]);
    await expect(
      h.service.execute('claim', tokens.other, {
        ...envelope('claim-held-a-x'),
        sessionId: workerSession.sessionId,
        generation: workerSession.generation,
        runId: h.older,
        kind: 'work',
        taskId: h.taskId(h.older),
        expectedAttempt: 0,
        invitationMessageId: oldWorkInvitation.messageId,
        processInstanceId: 'worker-a-x',
      }),
    ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });

    h.config.artifactOrigins = ['https://artifacts.invalid'];
    await h.service.execute('outcome', tokens.other, {
      ...envelope('complete-b-x'),
      sessionId: workerSession.sessionId,
      generation: workerSession.generation,
      assignmentId: worker.assignmentId,
      token: worker.token,
      processInstanceId: worker.processInstanceId,
      runId: h.newer,
      taskId: h.taskId(h.newer),
      attempt: 0,
      outcome: 'completed',
      sourceDigest: hash('worker-source'),
      evidenceDigest: hash('worker-evidence'),
      checks: [{ name: 'test', status: 'pass', evidenceDigest: hash('worker-evidence') }],
      artifacts: ['source', 'evidence'].map((kind) => ({
        uri: `https://artifacts.invalid/${kind}`,
        digest: hash(`worker-${kind}`),
        kind,
        shareWithTaskIds: [h.taskId(h.newer)],
      })),
    });
    await h.service.webhooks.runOnce();
    await inbox();
    expect((metadata(h.older) as CrossCrewPactRun).pactFallbacks?.[ab.pactId]).toBeUndefined();
    expect(h.store.getTask(tenant, h.taskId(h.older))!.state).toBe('ready');
    expect(h.store.getTask(tenant, h.taskId(h.older, 'independent'))!.state).toBe('blocked');
    const releasedInvitation = invites(h.older).find(
      (row) => row.kind === 'work' && row.taskId === h.taskId(h.older) && row.state === 'active',
    )!;
    expect(releasedInvitation).toBeDefined();
    await expect(
      h.service.execute('claim', tokens.other, {
        ...envelope('claim-released-a-x'),
        sessionId: workerSession.sessionId,
        generation: workerSession.generation,
        runId: h.older,
        kind: 'work',
        taskId: h.taskId(h.older),
        expectedAttempt: 0,
        invitationMessageId: releasedInvitation.messageId,
        processInstanceId: 'worker-a-x',
      }),
    ).resolves.toMatchObject({ kind: 'work', taskId: h.taskId(h.older) });
  });
});
