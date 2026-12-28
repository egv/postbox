import { afterEach, describe, expect, it } from 'vitest';
import { poolInviteContract } from '../../src/contracts/runner-pool';
import { conforms } from '../../src/contracts/validation';
import type {
  SharedBulletinBatchIdentity,
  SharedCredential,
  SharedOperation,
} from '../../src/domain/shared';
import { CrossCrewBulletins } from '../../src/services/cross-crew-bulletins';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { sharedServiceAccess } from '../../src/services/shared-access';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, tenant, tokens } from '../helpers/shared-026';

interface CoordinationFacade {
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void;
}

describe.each(['memory', 'sqlite'] as const)('%s bulletin pool lifecycle', (adapter) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  afterEach(async () => {
    await h?.close();
  });

  const metadata = () => h.store.getSharedRun(tenant, h.older)!;
  const outstanding = () =>
    metadata().coordination!.invitations.filter(
      (row) => row.kind === 'coordination' && row.state !== 'retired',
    );

  function publish(milestoneId: string) {
    return sharedServiceAccess(
      { credentialId: 'operator', userId: 'operator', poolId: null, tenantId: tenant },
      'scope',
      'reconcile',
    )(() =>
      new CrossCrewBulletins(h.store, h.clock, h.bus, tenant).publish({
        scopeId: 'scope',
        sourceRunId: h.newer,
        milestoneId,
        kind: 'peer_contract_changed',
        summary: milestoneId,
        paths: ['src/common/api.ts'],
      }),
    )[0]!;
  }

  async function setup() {
    h = await pactHarness(adapter);
    const first = publish('first');
    h.store.transaction(() => {
      const internal = h.service as unknown as CoordinationFacade;
      const context = internal.boundRun(h.config.credentials[1]!, h.older);
      internal.refreshReady(h.config.credentials[1]!, context, 'pool-refresh', 'reconcile');
      h.store.putSharedRun(context.metadata);
    });
    const invitation = outstanding()[0]!;
    expect(invitation).toMatchObject({ coordinationKind: 'bulletin', state: 'active' });
    const second = publish('second-before-claim');
    const assignment = (await h.service.execute('claim', tokens.contributor, {
      ...envelope('pool-bulletin-claim'),
      ...h.session,
      runId: h.older,
      kind: 'coordination',
      coordinationKind: 'bulletin',
      bulletinBatch: invitation.bulletinBatch,
      invitationMessageId: invitation.messageId,
      processInstanceId: 'pool-bulletin-process',
    })) as {
      assignmentId: string;
      processInstanceId: string;
      token: string;
      bulletinBatch: SharedBulletinBatchIdentity;
    };
    expect(assignment.bulletinBatch.bulletinIds).toEqual([first.bulletinId, second.bulletinId]);
    const pool = new PoolInvitesService({
      store: h.store,
      shared: h.config,
      clock: h.clock,
      bus: h.bus,
      coordinatorUrl: 'http://127.0.0.1:4100',
      binaryBaseUrl: 'https://artifacts.example.test',
      verifyGitHubIdentity: async () => null,
    });
    const authority = {
      scopeId: 'scope',
      ...h.session,
      runId: h.older,
      assignmentId: assignment.assignmentId,
      processInstanceId: assignment.processInstanceId,
      token: assignment.token,
      coordinationKind: 'bulletin' as const,
      bulletinBatch: assignment.bulletinBatch,
    };
    return { pool, authority, assignment, invitation };
  }

  it('authenticates the claimed snapshot for charter access and rejects stale identities', async () => {
    const { pool, authority, invitation } = await setup();
    expect(pool.runCharter(tokens.contributor, authority)).toEqual({
      runId: h.older,
      charter: null,
    });
    for (const patch of [
      { bulletinBatch: invitation.bulletinBatch },
      { bulletinBatch: { ...authority.bulletinBatch, batchId: 'stale-batch' } },
      { bulletinBatch: { ...authority.bulletinBatch, bulletinIds: ['unclaimed'] } },
      { generation: authority.generation + 1 },
      { processInstanceId: 'another-process' },
      { assignmentId: 'another-assignment' },
      { token: 't'.repeat(43) },
    ])
      expect(() => pool.runCharter(tokens.contributor, { ...authority, ...patch })).toThrow(
        expect.objectContaining({ code: 'STALE_ASSIGNMENT' }),
      );
    const before = metadata();
    expect(() =>
      pool.runCharter(tokens.contributor, { ...authority, pactId: 'pact', pactRound: 1 }),
    ).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    expect(metadata()).toEqual(before);
    const scope = h.store.getSharedScope(tenant, 'scope')!;
    h.store.putSharedScope({ ...scope, plannerPoolIds: [] });
    expect(() => pool.runCharter(tokens.contributor, authority)).toThrow(
      expect.objectContaining({ code: 'STALE_ASSIGNMENT' }),
    );
  });

  it('quota release restores the snapshot and later arrivals without changing other work', async () => {
    const { pool, authority, assignment } = await setup();
    const later = publish('later-during-execution');
    h.store.putSharedSession({
      ...h.store.getSharedSession(tenant, h.session.sessionId)!,
      provider: 'codex',
    });
    const seeded = metadata();
    const planner = seeded.coordination!.assignments.find((row) => row.kind === 'planning')!;
    const member = h.store.getCrewMember(tenant, planner.memberId)!;
    for (const kind of ['work', 'review', 'qa'] as const) {
      const memberId = 'active-' + kind;
      h.store.insertActor({
        id: memberId,
        tenantId: tenant,
        displayName: memberId,
        kind: 'agent',
        createdAt: h.clock.now().toISOString(),
      });
      h.store.insertCrewMember({
        ...member,
        id: memberId,
        role: kind === 'work' ? 'worker' : kind === 'review' ? 'reviewer' : 'qa',
        state: 'active',
      });
      const taskId =
        kind === 'qa' ? undefined : h.taskId(h.older, kind === 'work' ? 'schema' : 'independent');
      if (taskId) {
        const task = h.store.getTask(tenant, taskId)!;
        h.store.updateTask({
          ...task,
          state: kind === 'work' ? 'in_progress' : 'completed',
          claimedBy: memberId,
        });
      }
      seeded.coordination!.assignments.push({
        ...planner,
        assignmentId: memberId,
        kind,
        taskId,
        planningAttempt: undefined,
        attempt: 0,
        memberId,
        workspaceId: memberId,
        processInstanceId: memberId,
        state: 'active',
      });
      h.store.insertReservation({
        id: memberId,
        tenantId: tenant,
        path: 'src/' + kind,
        holderActorId: memberId,
        crewRunId: h.older,
        state: 'held',
        createdAt: h.clock.now().toISOString(),
        releasedAt: null,
      });
    }
    h.store.putSharedRun(seeded);
    const before = metadata();
    const tasks = h.store.listTasks(h.older);
    const reservations = h.store.listHeldReservations(tenant);
    expect(() =>
      pool.releaseQuota(tokens.contributor, {
        ...authority,
        bulletinBatch: { ...authority.bulletinBatch, batchId: 'stale-batch' },
        provider: 'codex',
        resetsAt: '2026-12-20T13:00:00.000Z',
      }),
    ).toThrow(expect.objectContaining({ code: 'STALE_ASSIGNMENT' }));
    expect(metadata()).toEqual(before);
    expect(h.store.listTasks(h.older)).toEqual(tasks);
    expect(h.store.listHeldReservations(tenant)).toEqual(reservations);
    const release = pool.releaseQuota(tokens.contributor, {
      ...authority,
      provider: 'codex',
      resetsAt: '2026-12-20T13:00:00.000Z',
    });
    expect(release).toMatchObject({
      assignmentId: assignment.assignmentId,
      coordinationKind: 'bulletin',
      bulletinBatch: assignment.bulletinBatch,
      retryCost: 0,
    });
    expect(conforms(poolInviteContract.quotaRelease.outputSchema, release)).toBe(true);
    expect(outstanding()).toHaveLength(1);
    expect(outstanding()[0]).toMatchObject({
      coordinationKind: 'bulletin',
      state: 'active',
      bulletinBatch: {
        bulletinIds: [...assignment.bulletinBatch.bulletinIds, later.bulletinId],
      },
    });
    expect(metadata().pendingBulletins?.map((row) => row.bulletinId)).toEqual([
      ...assignment.bulletinBatch.bulletinIds,
      later.bulletinId,
    ]);
    expect(
      metadata().coordination!.assignments.filter((row) => row.kind !== 'coordination'),
    ).toEqual(before.coordination!.assignments.filter((row) => row.kind !== 'coordination'));
    expect(h.store.listTasks(h.older)).toEqual(tasks);
    expect(h.store.listHeldReservations(tenant)).toEqual(reservations);
    expect(metadata().planningState).toBe(before.planningState);
    expect(() => pool.runCharter(tokens.contributor, authority)).toThrow(
      expect.objectContaining({ code: 'STALE_ASSIGNMENT' }),
    );
  });

  it('rejects a quarantined bulletin lease without restoring or consuming its snapshot', async () => {
    const { pool, authority, assignment } = await setup();
    h.store.putSharedSession({
      ...h.store.getSharedSession(tenant, h.session.sessionId)!,
      provider: 'codex',
    });
    const run = metadata();
    const record = run.coordination!.assignments.find(
      (row) => row.assignmentId === assignment.assignmentId,
    )!;
    record.state = 'suspect';
    run.coordination!.quarantines.push({
      assignmentId: record.assignmentId,
      scopeId: record.scopeId,
      poolId: record.poolId,
      hostId: record.hostId,
      workspaceId: record.workspaceId,
      reason: 'lease expired',
    });
    h.store.putSharedRun(run);
    const before = metadata();
    expect(() => pool.runCharter(tokens.contributor, authority)).toThrow(
      expect.objectContaining({ code: 'STALE_ASSIGNMENT' }),
    );
    expect(() =>
      pool.releaseQuota(tokens.contributor, {
        ...authority,
        provider: 'codex',
        resetsAt: '2026-12-20T13:00:00.000Z',
      }),
    ).toThrow(expect.objectContaining({ code: 'STALE_ASSIGNMENT' }));
    expect(metadata()).toEqual(before);
  });
});
