import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import type { CrossCrewBulletinAggregate, CrossCrewPact } from '../../src/domain/cross-crew';
import type {
  SharedBulletinBatchIdentity,
  SharedCoordinationCompleteInput,
  SharedCoordinationCompletionReceipt,
  SharedCredential,
  SharedInvitationRecord,
  SharedOperation,
} from '../../src/domain/shared';
import { CrossCrewBulletins } from '../../src/services/cross-crew-bulletins';
import { sharedServiceAccess } from '../../src/services/shared-access';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, hash, tenant, tokens } from '../helpers/shared-026';

interface CoordinationFacade {
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void;
}

interface BulletinAssignment {
  assignmentId: string;
  runId: string;
  token: string;
  processInstanceId: string;
  coordinationKind: 'bulletin';
  bulletinBatch: SharedBulletinBatchIdentity;
  bulletins: CrossCrewBulletinAggregate;
  leaseRevision: number;
}

describe.each(['memory', 'sqlite'] as const)('%s unified coordination lifecycle', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  let directory: string;
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'postbox-bulletin-lifecycle-'));
    h = await pactHarness(kind === 'sqlite' ? new SqliteStore(join(directory, 'db')) : kind);
  });
  afterEach(async () => {
    await h?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const restart = () => {
    if (kind === 'sqlite') {
      h.store.close();
      h.restart(new SqliteStore(join(directory, 'db')));
    } else h.restart();
  };

  const metadata = (runId = h.older) => h.store.getSharedRun(tenant, runId)!;
  const invitations = (runId = h.older) =>
    metadata(runId).coordination!.invitations.filter(
      (row) => row.kind === 'coordination' && row.state !== 'retired',
    );
  const publish = (milestoneId: string) =>
    sharedServiceAccess(
      { credentialId: 'operator', userId: 'operator', poolId: null, tenantId: tenant },
      'scope',
      'reconcile',
    )(() =>
      new CrossCrewBulletins(h.store, h.clock, h.bus, tenant).publish({
        scopeId: 'scope',
        sourceRunId: h.newer,
        milestoneId,
        kind: 'peer_contract_changed',
        summary: `Contract milestone ${milestoneId}`,
        paths: ['src/common/api.ts'],
      }),
    );
  const refresh = (runId = h.older) =>
    h.store.transaction(() => {
      const internal = h.service as unknown as CoordinationFacade;
      const context = internal.boundRun(h.config.credentials[1]!, runId);
      internal.refreshReady(h.config.credentials[1]!, context, 'bulletin-refresh', 'reconcile');
      h.store.putSharedRun(context.metadata);
    });
  const claim = (invitation: SharedInvitationRecord, requestId = 'claim-bulletin') =>
    h.service.execute('claim', tokens.contributor, {
      ...envelope(requestId),
      ...h.session,
      runId: h.older,
      kind: 'coordination',
      coordinationKind: 'bulletin',
      bulletinBatch: invitation.bulletinBatch,
      invitationMessageId: invitation.messageId,
      processInstanceId: requestId,
    }) as Promise<BulletinAssignment>;
  const completion = (
    assignment: BulletinAssignment,
    requestId = 'complete-bulletin',
  ): SharedCoordinationCompleteInput => ({
    ...envelope(requestId),
    contractVersion: '1.0',
    ...h.session,
    runId: h.older,
    assignmentId: assignment.assignmentId,
    processInstanceId: assignment.processInstanceId,
    token: assignment.token,
    coordinationKind: 'bulletin',
    bulletinBatch: assignment.bulletinBatch,
    action: 'no_action',
  });
  const complete = (input: SharedCoordinationCompleteInput) =>
    h.service.execute(
      'coordination_complete',
      tokens.contributor,
      input,
    ) as Promise<SharedCoordinationCompletionReceipt>;

  const propose = (requestId: string) =>
    h.service.execute('pact_propose', tokens.contributor, {
      ...h.proposeInput(requestId),
      proposal: {
        kind: 'shared_contract',
        terms: { reason: 'Preserve the common API contract', contracts: ['API.v1'] },
      },
    }) as Promise<CrossCrewPact>;
  const inbox = () =>
    h.service.execute('inbox', tokens.contributor, {
      contractVersion: '1.0',
      correlationId: 'bulletin-inbox',
      scopeId: 'scope',
      ...h.session,
      role: 'planner',
      waitMs: 0,
      limit: 100,
    });

  it('coalesces concurrent milestone bursts into one invitation and snapshots at claim', async () => {
    const tasks = h.store.listTasks(h.older);
    const reservations = h.store.listHeldReservations(tenant);
    const assignments = metadata().coordination!.assignments;
    const publications = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        Promise.resolve().then(() => {
          const published = publish(`burst-${index}`);
          refresh();
          return published[0]!;
        }),
      ),
    );
    expect(invitations()).toHaveLength(1);
    const invitation = invitations()[0]!;
    expect(invitation).toMatchObject({ kind: 'coordination', coordinationKind: 'bulletin' });
    const beforeClaim = publish('before-claim')[0]!;
    const assignment = await claim(invitation);
    expect(assignment.bulletinBatch.bulletinIds).toEqual([
      ...publications.map((entry) => entry.bulletinId),
      beforeClaim.bulletinId,
    ]);
    expect(conforms(sharedDefinition('CoordinationAssignment'), assignment)).toBe(true);
    expect(conforms(sharedDefinition('AssignmentView'), assignment)).toBe(true);
    expect(assignment.bulletins.entries.map((entry) => entry.bulletinId)).toEqual(
      assignment.bulletinBatch.bulletinIds,
    );
    expect(await claim(invitation)).toEqual(assignment);
    const later = publish('during-execution')[0]!;
    refresh();
    expect(invitations()).toHaveLength(1);
    expect(
      metadata().coordination!.assignments.find(
        (row) => row.assignmentId === assignment.assignmentId,
      ),
    ).toMatchObject({ state: 'active', bulletinBatch: assignment.bulletinBatch });
    const receipt = await complete(completion(assignment));
    expect(receipt).toMatchObject({
      assignmentId: assignment.assignmentId,
      coordinationKind: 'bulletin',
      bulletinBatch: assignment.bulletinBatch,
      action: 'no_action',
      replayed: false,
    });
    expect(metadata().bulletins?.entries.map((entry) => entry.bulletinId)).toEqual([
      later.bulletinId,
    ]);
    expect(invitations()).toHaveLength(1);
    expect(invitations()[0]!.messageId).not.toBe(invitation.messageId);
    expect(
      metadata().coordination!.assignments.filter((row) => row.kind !== 'coordination'),
    ).toEqual(assignments);
    expect(h.store.listTasks(h.older)).toEqual(tasks);
    expect(h.store.listHeldReservations(tenant)).toEqual(reservations);
  });

  it('renews and exposes bulletin-only leases, then replays completion without consuming later work', async () => {
    publish('initial');
    refresh();
    expect(invitations()).toHaveLength(1);
    const assignment = await claim(invitations()[0]!);
    const identity = completion(assignment);
    const { action, ...leaseIdentity } = identity;
    expect(action).toBe('no_action');
    await expect(
      h.service.execute('lease_renew', tokens.contributor, {
        ...leaseIdentity,
        ...envelope('renew-bulletin'),
        kind: 'coordination',
        expectedLeaseRevision: 0,
        renewSequence: 1,
        progressSequence: 0,
        processState: 'running',
      }),
    ).resolves.toMatchObject({ kind: 'coordination', state: 'active' });
    await expect(
      h.service.execute('status', tokens.contributor, {
        contractVersion: '1.0',
        correlationId: 'bulletin-status',
        runId: h.older,
        ...h.session,
      }),
    ).resolves.toMatchObject({
      leases: expect.arrayContaining([
        expect.objectContaining({
          assignmentId: assignment.assignmentId,
          coordinationKind: 'bulletin',
          bulletinBatch: assignment.bulletinBatch,
        }),
      ]),
    });
    const [receipt, retry] = await Promise.all([complete(identity), complete(identity)]);
    expect(retry).toEqual({ ...receipt, replayed: true });
    const later = publish('after-completion')[0]!;
    refresh();
    restart();
    expect(await complete(identity)).toEqual({ ...receipt, replayed: true });
    expect(metadata().bulletins?.entries.map((entry) => entry.bulletinId)).toEqual([
      later.bulletinId,
    ]);
    for (const patch of [
      { processInstanceId: 'stale-process' },
      { token: 'x'.repeat(43) },
      { generation: h.session.generation + 1 },
      { bulletinBatch: { ...identity.bulletinBatch, bulletinIds: [later.bulletinId] } },
    ])
      await expect(complete({ ...identity, ...patch })).rejects.toMatchObject({
        code: 'STALE_ASSIGNMENT',
      });
    await expect(
      complete({ ...identity, correlationId: 'changed-replay-envelope' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      complete({ ...identity, ...envelope('new-completion-request'), contractVersion: '1.0' }),
    ).rejects.toMatchObject({
      code: 'STALE_ASSIGNMENT',
    });
  });

  it('retains multiple pacts behind an outstanding bulletin turn and drains them serially', async () => {
    publish('before-pacts');
    refresh();
    const invitation = invitations()[0]!;
    const assignment = await claim(invitation);
    const first = await propose('first-pact');
    const second = await propose('second-pact');
    expect(first.pactId).not.toBe(second.pactId);
    expect(h.store.listCrossCrewPacts(tenant, 'scope')).toHaveLength(2);
    expect(invitations()).toHaveLength(1);
    expect(invitations()[0]!.messageId).toBe(invitation.messageId);
    restart();
    await inbox();
    expect(invitations()).toHaveLength(1);
    expect(
      metadata().coordination!.assignments.find(
        (row) => row.assignmentId === assignment.assignmentId,
      )?.state,
    ).toBe('active');
    await complete(completion(assignment));
    expect(invitations()).toHaveLength(1);
    for (const [index, pact] of [first, second].entries()) {
      expect(invitations()[0]!).toMatchObject({ pactId: pact.pactId, pactRound: 1 });
      const responder = await h.claimResponse(pact, `claim-queued-pact-${index}`);
      await h.service.execute(
        'pact_respond',
        tokens.contributor,
        h.respondInput(pact, responder, `respond-queued-pact-${index}`),
      );
      expect(invitations()).toHaveLength(index === 0 ? 1 : 0);
    }
    expect(h.store.listCrossCrewPacts(tenant, 'scope').map((pact) => pact.state)).toEqual([
      'accepted',
      'accepted',
    ]);
  });

  it('consumes only the bulletin snapshot attached to a successful pact response', async () => {
    const pact = await propose('pact-with-bulletin');
    const attached = publish('attached-to-pact')[0]!;
    const responder = await h.claimResponse(pact);
    const record = metadata().coordination!.assignments.find(
      (row) => row.assignmentId === responder.assignmentId,
    )!;
    expect(record.bulletinBatch?.bulletinIds).toEqual([attached.bulletinId]);
    const later = publish('after-pact-claim')[0]!;
    refresh();
    expect(invitations()).toHaveLength(1);
    const response = h.respondInput(pact, responder);
    await h.service.execute('pact_respond', tokens.contributor, response);
    expect(metadata().bulletins?.entries.map((entry) => entry.bulletinId)).toEqual([
      later.bulletinId,
    ]);
    expect(invitations()).toHaveLength(1);
    expect(invitations()[0]!).toMatchObject({ coordinationKind: 'bulletin' });
    await h.service.execute('pact_respond', tokens.contributor, response);
    expect(metadata().bulletins?.entries.map((entry) => entry.bulletinId)).toEqual([
      later.bulletinId,
    ]);
  });

  it('recovers a claimed bulletin after restart and rejects the fenced identity', async () => {
    publish('before-recovery');
    refresh();
    const old = await claim(invitations()[0]!);
    const later = publish('during-recovery')[0]!;
    const record = metadata().coordination!.assignments.find(
      (row) => row.assignmentId === old.assignmentId,
    )!;
    const tasks = h.store.listTasks(h.older);
    const reservations = h.store.listHeldReservations(tenant);
    restart();
    refresh();
    expect(
      metadata().coordination!.assignments.find((row) => row.assignmentId === old.assignmentId)
        ?.state,
    ).toBe('active');
    await h.service.execute('recover', tokens.operator, {
      ...envelope('recover-bulletin'),
      runId: h.older,
      assignmentId: old.assignmentId,
      expectedRevision: h.store.getCrewRevision(tenant, h.older),
      expectedLeaseRevision: record.leaseRevision,
      proofKind: 'verified_stop',
      replacementWorkspaceId: record.workspaceId,
      proofEvidenceDigest: hash('coordinator stopped'),
      note: 'Recover the bulletin-only turn',
    });
    expect(invitations()).toHaveLength(1);
    const replacement = await claim(invitations()[0]!, 'claim-recovered-bulletin');
    expect(replacement.assignmentId).not.toBe(old.assignmentId);
    expect(replacement.bulletinBatch.bulletinIds).toContain(later.bulletinId);
    for (const bulletinId of old.bulletinBatch.bulletinIds)
      expect(replacement.bulletinBatch.bulletinIds).toContain(bulletinId);
    await expect(complete(completion(old, 'stale-recovered-completion'))).rejects.toMatchObject({
      code: 'STALE_ASSIGNMENT',
    });
    await complete(completion(replacement, 'complete-recovered-bulletin'));
    expect(invitations()).toHaveLength(0);
    expect(h.store.listTasks(h.older)).toEqual(tasks);
    expect(h.store.listHeldReservations(tenant)).toEqual(reservations);
  });

  it('retains a burst beyond the bounded aggregate across restart until every bulletin is completed', async () => {
    const ids = await Promise.all(
      Array.from({ length: 70 }, (_, index) =>
        Promise.resolve().then(() => publish(`large-burst-${index}`)[0]!.bulletinId),
      ),
    );
    restart();
    await inbox();
    const completed: string[] = [];
    for (let turn = 0; turn < 3; turn += 1) {
      expect(invitations()).toHaveLength(1);
      const assignment = await claim(invitations()[0]!, `claim-large-burst-${turn}`);
      expect(assignment.bulletinBatch.bulletinIds.length).toBeLessThanOrEqual(32);
      completed.push(...assignment.bulletinBatch.bulletinIds);
      await complete(completion(assignment, `complete-large-burst-${turn}`));
    }
    expect(completed).toHaveLength(ids.length);
    expect(new Set(completed)).toEqual(new Set(ids));
    expect(invitations()).toHaveLength(0);
  });

  it('preserves pending bulletin work when the current pact expires', async () => {
    h.store.putSharedScope({ ...h.store.getSharedScope(tenant, 'scope')!, pactTimeoutSeconds: 1 });
    const pact = await propose('expiring-pact');
    const attached = publish('before-expiry-claim')[0]!;
    const responder = await h.claimResponse(pact);
    const later = publish('after-expiry-claim')[0]!;
    const independent = h.store.getTask(tenant, h.taskId(h.older, 'independent'));
    const reservations = h.store.listHeldReservations(tenant);
    const planners = metadata().coordination!.assignments.filter((row) => row.kind === 'planning');
    h.clock.advanceMs(1000);
    await h.service.webhooks.runOnce();
    await inbox();
    expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)?.state).toBe('accepted');
    expect(
      metadata().coordination!.assignments.find(
        (row) => row.assignmentId === responder.assignmentId,
      )?.state,
    ).toBe('completed');
    expect(invitations()).toHaveLength(1);
    expect(invitations()[0]!).toMatchObject({ coordinationKind: 'bulletin' });
    const bulletinTurn = await claim(invitations()[0]!, 'claim-after-pact-expiry');
    expect(new Set(bulletinTurn.bulletinBatch.bulletinIds)).toEqual(
      new Set([attached.bulletinId, later.bulletinId]),
    );
    await complete(completion(bulletinTurn, 'complete-after-pact-expiry'));
    expect(h.store.getTask(tenant, h.taskId(h.older, 'independent'))).toEqual(independent);
    expect(metadata().coordination!.assignments.filter((row) => row.kind === 'planning')).toEqual(
      planners,
    );
    expect(h.store.listHeldReservations(tenant)).toEqual(reservations);
  });

  it('wakes a waiting Planner inbox immediately when a bulletin is published', async () => {
    const initial = (await inbox()) as { deliveries: Array<{ messageId: string }> };
    await h.service.execute('inbox_ack', tokens.contributor, {
      ...envelope('ack-planning-before-wait'),
      ...h.session,
      scopeId: 'scope',
      role: 'planner',
      messageIds: initial.deliveries.map((entry) => entry.messageId),
    });
    expect(await inbox()).toEqual({ deliveries: [] });
    vi.useFakeTimers();
    const wait = vi.spyOn(h.services.wakeup, 'wait');
    let received: unknown;
    const polling = h.service
      .execute('inbox', tokens.contributor, {
        contractVersion: '1.0',
        correlationId: 'bulletin-long-poll',
        scopeId: 'scope',
        ...h.session,
        role: 'planner',
        waitMs: 25_000,
        limit: 100,
      })
      .then((result) => {
        received = result;
        return result;
      });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(wait).toHaveBeenCalled();
      expect(received).toBeUndefined();
      publish('wake-long-poll');
      await vi.advanceTimersByTimeAsync(0);
      expect(received).toEqual({
        deliveries: [
          expect.objectContaining({
            runId: h.older,
            kind: 'coordination_request',
            coordinationKind: 'bulletin',
          }),
        ],
      });
      expect(invitations()).toHaveLength(1);
      await polling;
    } finally {
      await vi.runAllTimersAsync();
      await polling;
      wait.mockRestore();
      vi.useRealTimers();
    }
  });
});
