import { describe, expect, it, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { poolInviteContract } from '../src/contracts/runner-pool';
import { buildApp } from '../src/http/app';
import { registerPoolJoinRoutes } from '../src/http/routes/pool-join';
import { buildServices } from '../src/services/container';
import { PoolInvitesService } from '../src/services/pool-invites';
import { SqliteStore } from '../src/store/sqlite/sqlite-store';
import { coordinationHarness, renewal, type Assignment } from './helpers/shared-026.coordination';
import { envelope, hash, tenant, tokens } from './helpers/shared-026';

const path = '/v1/shared/assignment-failure';

async function failureHarness(
  storage: 'memory' | 'sqlite',
  target: 'review' | 'qa',
  listener: 'standard' | 'pool' = 'pool',
) {
  const h = await coordinationHarness(storage, false, { inProcess: true });
  try {
    const [workInvitation] = await h.inbox('b', 'worker');
    const work = await h.claim('b', workInvitation!);
    expect(work.status).toBe(200);
    const outcome = await h.request(
      'outcome',
      await h.outcomeInput(work.body as unknown as Assignment),
      tokens.other,
    );
    expect(outcome.status, JSON.stringify(outcome.body)).toBe(200);
    const [reviewInvitation] = await h.inbox('a', 'reviewer');
    const review = await h.claim('a', reviewInvitation!, 'claim-review');
    expect(review.status, JSON.stringify(review.body)).toBe(200);
    const assigned = review.body as unknown as Assignment;
    const metadata = h.store.getSharedRun(tenant, h.runId)!;
    const assignment = metadata.coordination!.assignments.find(
      (entry) => entry.assignmentId === assigned.assignmentId,
    )!;
    const invitation = metadata.coordination!.invitations.find(
      (entry) => entry.messageId === reviewInvitation!.messageId,
    )!;
    if (target === 'qa') {
      const session = h.store.getSharedSession(tenant, assigned.sessionId)!;
      const grant = h.store.getSharedGrant(tenant, 'scope', session.poolId)!;
      h.shared.credentials
        .find((entry) => entry.id === session.credentialId)!
        .capabilities.push('qa');
      h.store.putSharedSession({ ...session, capabilities: [...session.capabilities, 'qa'] });
      h.store.putSharedGrant({ ...grant, capabilities: [...grant.capabilities, 'qa'] });
      const scope = h.store.getSharedScope(tenant, 'scope')!;
      h.store.putSharedScope({
        ...scope,
        mailboxes: { ...scope.mailboxes!, qa: invitation.mailboxActorId },
      });
      const member = h.store.getCrewMember(tenant, assigned.memberId)!;
      h.store.updateCrewMember({ ...member, role: 'qa' });
      Object.assign(metadata, {
        stage: 'in_qa',
        qaState: 'in_qa',
        qaAttempt: 2,
        reviewedIntegrationSha: 'a'.repeat(40),
      });
      for (const record of [assignment, invitation]) {
        record.kind = 'qa';
        record.attempt = 2;
        record.reviewedIntegrationSha = 'a'.repeat(40);
        delete record.taskId;
        delete record.sourceDigest;
        delete record.checksDigest;
      }
      h.store.putSharedRun(metadata);
    }
    const input = {
      requestId: 'local-failure',
      scopeId: 'scope',
      runId: h.runId,
      sessionId: assigned.sessionId,
      generation: assigned.generation,
      assignmentId: assigned.assignmentId,
      processInstanceId: assigned.processInstanceId,
      token: assigned.token,
      kind: target,
      localCessationConfirmed: true,
      failureClass: 'execution_rejected',
      ...(target === 'review'
        ? {
            taskId: assigned.taskId!,
            attempt: assigned.attempt!,
            sourceDigest: invitation.sourceDigest!,
            checksDigest: invitation.checksDigest!,
          }
        : { qaAttempt: 2, reviewedIntegrationSha: 'a'.repeat(40) }),
    };
    const service = new PoolInvitesService({
      coordinatorUrl: 'https://coordinator.example',
      binaryBaseUrl: 'https://artifacts.example/postbox',
      clock: h.clock,
      shared: h.shared,
      bus: h.services.bus,
      wakeup: h.services.wakeup,
      store: h.store,
      verifyGitHubIdentity: async () => null,
    });
    const app = buildApp(h.services);
    if (listener === 'pool') registerPoolJoinRoutes(app, service);
    return {
      ...h,
      app,
      service,
      assigned,
      invitation,
      input,
      post: (payload: object = input, bearer = tokens.contributor) =>
        app.inject({
          method: 'POST',
          url: path,
          headers: { authorization: `Bearer ${bearer}` },
          payload,
        }),
      async close() {
        await app.close();
        await h.close();
      },
    };
  } catch (error) {
    await h.close();
    throw error;
  }
}

describe.each([
  ['memory', 'standard'],
  ['memory', 'pool'],
  ['sqlite', 'standard'],
  ['sqlite', 'pool'],
] as const)('%s %s assignment failure', (storage, listener) => {
  describe.each(['review', 'qa'] as const)('%s', (target) => {
    it('fences the stopped assignment and replaces it at exactly the same target without charging quota or attempts', async () => {
      const h = await failureHarness(storage, target, listener);
      try {
        const before = h.store.getSharedRun(tenant, h.runId)!;
        const taskBefore = h.store.getTask(tenant, h.ids.a);
        const now = h.clock.now().toISOString();
        h.store.insertReservation({
          id: 'local-failure-reservation',
          tenantId: tenant,
          path: 'src/change.ts',
          holderActorId: h.assigned.memberId,
          crewRunId: h.runId,
          state: 'held',
          createdAt: now,
          releasedAt: null,
        });
        const response = await h.post();
        expect(response.statusCode, response.body).toBe(200);
        expect(
          Value.Check(poolInviteContract.assignmentFailure.outputSchema, response.json()),
        ).toBe(true);
        const result = response.json();
        expect(result).toMatchObject({
          requestId: h.input.requestId,
          assignmentId: h.assigned.assignmentId,
          kind: target,
          failureClass: 'execution_rejected',
          retryCost: 0,
          ...(target === 'review'
            ? {
                taskId: h.ids.a,
                attempt: 0,
                sourceDigest: h.invitation.sourceDigest,
                checksDigest: h.invitation.checksDigest,
              }
            : { qaAttempt: 2, reviewedIntegrationSha: 'a'.repeat(40) }),
        });
        const after = h.store.getSharedRun(tenant, h.runId)!;
        const coordination = after.coordination!;
        expect(
          coordination.assignments.find((entry) => entry.assignmentId === h.assigned.assignmentId)
            ?.state,
        ).toBe('fenced');
        expect(
          coordination.invitations.find((entry) => entry.messageId === h.invitation.messageId)
            ?.state,
        ).toBe('retired');
        const replacements = coordination.invitations.filter(
          (entry) => entry.kind === target && entry.state === 'active',
        );
        expect(replacements).toHaveLength(1);
        expect(replacements[0]).toMatchObject({
          messageId: result.replacementInvitationMessageId,
          kind: target,
          attempt: target === 'review' ? 0 : 2,
          ...(target === 'review'
            ? {
                taskId: h.ids.a,
                sourceDigest: h.invitation.sourceDigest,
                checksDigest: h.invitation.checksDigest,
              }
            : { reviewedIntegrationSha: 'a'.repeat(40) }),
        });
        expect(replacements[0]!.messageId).not.toBe(h.invitation.messageId);
        expect(h.store.getTask(tenant, h.ids.a)).toEqual(taskBefore);
        expect(after.qaAttempt).toBe(before.qaAttempt);
        expect(after.qaState).toBe(before.qaState);
        expect(after.reviewedIntegrationSha).toBe(before.reviewedIntegrationSha);
        expect(after.stage).toBe(before.stage);
        expect(coordination.outcomes).toEqual(before.coordination!.outcomes);
        expect(coordination.reviewBindings).toEqual(before.coordination!.reviewBindings);
        expect(coordination.recoveries).toEqual(before.coordination!.recoveries);
        expect(coordination.quarantines).toEqual(before.coordination!.quarantines);
        expect(h.store.getCrewMember(tenant, h.assigned.memberId)?.state).toBe('finished');
        expect(h.store.getReservation(tenant, 'local-failure-reservation')?.state).toBe('released');
        expect(h.service.quotaState('pool-a', 'codex')).toBeUndefined();
        expect(h.service.quotaState('pool-a', 'claude-code')).toBeUndefined();
        const receipt = h.store.getSharedRequest(
          tenant,
          'contributor',
          'assignment_failure',
          h.input.requestId,
        );
        expect(receipt).toMatchObject({
          requestId: h.input.requestId,
          credentialId: 'contributor',
          fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          response: result,
        });
        expect(
          coordination.assignments.find((entry) => entry.assignmentId === h.assigned.assignmentId)
            ?.failure,
        ).toMatchObject({
          requestId: h.input.requestId,
          failureClass: 'execution_rejected',
          localCessationConfirmed: true,
          at: now,
        });
        expect(JSON.stringify(receipt)).not.toContain(h.assigned.token);
        if (target === 'review') {
          expect(
            (await h.request('lease_renew', renewal(h.assigned, 'old-lease'), tokens.contributor))
              .body,
          ).toMatchObject({ code: 'STALE_ASSIGNMENT' });
          expect(await h.inbox('b', 'reviewer')).toEqual([]);
          const [replacement] = await h.inbox('a', 'reviewer');
          const reclaimed = await h.claim('a', replacement!, 'replacement-review');
          expect(reclaimed.status, JSON.stringify(reclaimed.body)).toBe(200);
          expect(reclaimed.body).toMatchObject({
            attempt: 0,
            sourceDigest: h.invitation.sourceDigest,
          });
        }
      } finally {
        await h.close();
      }
    });

    it('requires exact live authority, exact coordinates, a bounded classification, and confirmed cessation', async () => {
      const h = await failureHarness(storage, target, listener);
      try {
        const before = h.store.getSharedRun(tenant, h.runId);
        expect((await h.post(h.input, 'invalid')).statusCode).toBe(401);
        expect((await h.post(h.input, tokens.other)).json()).toMatchObject({
          code: 'STALE_ASSIGNMENT',
        });
        expect((await h.post(h.input, tokens.operator)).statusCode).toBe(403);
        const recover = await h.request(
          'recover',
          {
            ...envelope('still-requires-operator'),
            runId: h.runId,
            assignmentId: h.assigned.assignmentId,
            expectedRevision: 0,
            expectedLeaseRevision: 0,
            proofKind: 'verified_stop',
            proofEvidenceDigest: hash('local cessation'),
            note: 'Local cessation does not grant operator recovery permission',
          },
          tokens.contributor,
        );
        expect(recover.status, JSON.stringify(recover.body)).toBe(403);
        const staleFields = {
          assignmentId: 'other-assignment',
          runId: 'other-run',
          sessionId: 'other-session',
          generation: h.input.generation + 1,
          processInstanceId: 'other-process',
          token: 'X'.repeat(43),
          ...(target === 'review'
            ? {
                taskId: h.ids.b,
                attempt: 1,
                sourceDigest: 'b'.repeat(64),
                checksDigest: 'c'.repeat(64),
              }
            : { qaAttempt: 3, reviewedIntegrationSha: 'b'.repeat(40) }),
        };
        for (const [field, value] of Object.entries(staleFields)) {
          const response = await h.post({ ...h.input, [field]: value });
          expect(response.json(), field).toMatchObject({ code: 'STALE_ASSIGNMENT' });
        }
        for (const field of Object.keys(h.input)) {
          const incomplete: Record<string, unknown> = { ...h.input };
          delete incomplete[field];
          const response = await h.post(incomplete);
          expect(response.statusCode, field).toBe(400);
        }
        for (const patch of [
          { localCessationConfirmed: false },
          { failureClass: 'free form failure text' },
          { failureClass: 'x'.repeat(4096) },
          { kind: 'work' },
          { note: 'unbounded local process log' },
          ...(target === 'review' ? [{ qaAttempt: 2 }] : [{ taskId: h.runId, attempt: 2 }]),
        ]) {
          expect((await h.post({ ...h.input, ...patch })).statusCode).toBe(400);
        }
        expect(h.store.getSharedRun(tenant, h.runId)).toEqual(before);
        const suspect = structuredClone(before!);
        suspect.coordination!.assignments.find(
          (entry) => entry.assignmentId === h.assigned.assignmentId,
        )!.state = 'suspect';
        h.store.putSharedRun(suspect);
        expect((await h.post()).json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
        expect(h.store.getSharedRun(tenant, h.runId)).toEqual(suspect);
        const quarantined = structuredClone(before!);
        const assignment = quarantined.coordination!.assignments.find(
          (entry) => entry.assignmentId === h.assigned.assignmentId,
        )!;
        quarantined.coordination!.quarantines.push({
          assignmentId: assignment.assignmentId,
          scopeId: assignment.scopeId,
          poolId: assignment.poolId,
          hostId: assignment.hostId,
          workspaceId: assignment.workspaceId,
          reason: 'operator recovery required',
        });
        h.store.putSharedRun(quarantined);
        expect((await h.post()).json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
        expect(h.store.getSharedRun(tenant, h.runId)).toEqual(quarantined);
        h.store.putSharedRun(before!);
        h.clock.advanceMs(3 * 60 * 60_000);
        expect((await h.post()).json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
        expect(h.store.getSharedRun(tenant, h.runId)).toEqual(before);
      } finally {
        await h.close();
      }
    });

    it('replays a lost response once and rejects changed requests or fresh requests for the fenced assignment', async () => {
      const h = await failureHarness(storage, target, listener);
      try {
        const first = await h.post();
        expect(first.statusCode, first.body).toBe(200);
        const receipt = first.json();
        const after = h.store.getSharedRun(tenant, h.runId);
        for (let retry = 0; retry < 3; retry++) {
          const replay = await h.post({ ...h.input, correlationId: `retry-${retry}` });
          expect(replay.statusCode, replay.body).toBe(200);
          expect(replay.json()).toEqual(receipt);
        }
        expect((await h.post({ ...h.input, failureClass: 'invalid_result' })).json()).toMatchObject(
          { code: 'CONFLICT' },
        );
        expect((await h.post({ ...h.input, requestId: 'different-request' })).json()).toMatchObject(
          { code: 'STALE_ASSIGNMENT' },
        );
        expect((await h.post({ ...h.input, processInstanceId: 'wrong-process' })).statusCode).toBe(
          409,
        );
        expect((await h.post(h.input, tokens.other)).statusCode).toBe(409);
        expect((await h.post({ ...h.input, runId: 'another-run' })).json()).toMatchObject({
          code: 'CONFLICT',
        });
        expect(h.store.getSharedRun(tenant, h.runId)).toEqual(after);
        const session = h.store.getSharedSession(tenant, h.assigned.sessionId)!;
        h.store.putSharedSession({ ...session, generation: session.generation + 1 });
        expect((await h.post()).json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
        h.store.putSharedSession(session);
        const grant = h.store.getSharedGrant(tenant, 'scope', session.poolId)!;
        h.store.putSharedGrant({ ...grant, enabled: false });
        expect((await h.post()).statusCode).toBe(403);
        h.store.putSharedGrant(grant);
        h.store.putSharedGrant({
          ...grant,
          roles: [],
          capabilities: grant.capabilities.filter((capability) => capability !== 'qa'),
        });
        expect((await h.post()).statusCode).toBe(403);
        h.store.putSharedGrant(grant);
        h.store.putSharedSession({ ...session, workspaceIds: [] });
        expect((await h.post()).statusCode).toBe(403);
        h.store.putSharedSession(session);
        const advanced = h.store.getSharedRun(tenant, h.runId)!;
        if (target === 'review') {
          const task = h.store.getTask(tenant, h.ids.a)!;
          h.store.updateTask({ ...task, attempt: task.attempt + 1 });
        } else {
          advanced.qaAttempt = 3;
          advanced.reviewedIntegrationSha = 'b'.repeat(40);
          h.store.putSharedRun(advanced);
        }
        const lateReplay = await h.post();
        expect(lateReplay.statusCode, lateReplay.body).toBe(200);
        expect(lateReplay.json()).toEqual(receipt);
        expect(h.store.getSharedRun(tenant, h.runId)).toEqual(advanced);
      } finally {
        await h.close();
      }
    });

    it('retires all invitations tied to the assignment and preserves verification metadata on one replacement', async () => {
      const h = await failureHarness(storage, target, listener);
      try {
        const metadata = h.store.getSharedRun(tenant, h.runId)!;
        const invitation = metadata.coordination!.invitations.find(
          (entry) => entry.messageId === h.invitation.messageId,
        )!;
        const verification = {
          originalAssignmentId: 'original-work-assignment',
          originalProducerMemberId: 'original-producer-member',
          originalProducerUserId: 'original-producer-user',
          baseSha: 'b'.repeat(40),
          commitSha: 'c'.repeat(40),
          treeSha: 'd'.repeat(40),
          reviewedIntegrationTreeSha: 'e'.repeat(40),
          requiredChecksDigest: 'f'.repeat(64),
          stageCheckOutcomeSummary: 'all_passed' as const,
          verificationJobIds: ['retained-check-job'],
          failedJobIds: [],
        };
        Object.assign(invitation, verification);
        metadata.coordination!.invitations.push({
          ...invitation,
          state: 'active',
          messageId: 'additional-assignment-invitation',
        });
        h.store.putSharedRun(metadata);
        const response = await h.post();
        expect(response.statusCode, response.body).toBe(200);
        const after = h.store.getSharedRun(tenant, h.runId)!.coordination!;
        expect(
          after.invitations.filter((entry) => entry.assignmentId === h.assigned.assignmentId),
        ).toEqual([
          expect.objectContaining({ messageId: h.invitation.messageId, state: 'retired' }),
          expect.objectContaining({
            messageId: 'additional-assignment-invitation',
            state: 'retired',
          }),
        ]);
        const replacements = after.invitations.filter(
          (entry) => entry.kind === target && entry.state === 'active',
        );
        expect(replacements).toHaveLength(1);
        expect(replacements[0]).toMatchObject(verification);
        expect(replacements[0]).not.toHaveProperty('assignmentId');
        expect(replacements[0]).not.toHaveProperty('sessionId');
      } finally {
        await h.close();
      }
    });

    it('rolls back fencing and the receipt if replacement delivery fails, then accepts the same request', async () => {
      const h = await failureHarness(storage, target, listener);
      const before = h.store.getSharedRun(tenant, h.runId);
      const send = vi.spyOn(h.services.bus, 'send');
      try {
        send.mockImplementationOnce(() => {
          throw new Error('injected delivery failure');
        });
        expect((await h.post()).statusCode).toBe(500);
        expect(h.store.getSharedRun(tenant, h.runId)).toEqual(before);
        expect(
          h.store.getSharedRequest(tenant, 'contributor', 'assignment_failure', h.input.requestId),
        ).toBeUndefined();
        const retry = await h.post();
        expect(retry.statusCode, retry.body).toBe(200);
        expect(
          h.store
            .getSharedRun(tenant, h.runId)!
            .coordination!.invitations.filter(
              (entry) => entry.kind === target && entry.state === 'active',
            ),
        ).toHaveLength(1);
      } finally {
        send.mockRestore();
        await h.close();
      }
    });

    if (listener === 'pool')
      it('keeps quota release behavior when sharing the assignment replacement transition', async () => {
        const h = await failureHarness(storage, target, listener);
        try {
          const session = h.store.getSharedSession(tenant, h.assigned.sessionId)!;
          h.store.putSharedSession({ ...session, provider: 'codex' });
          const resetsAt = new Date(h.clock.now().getTime() + 60_000).toISOString();
          const input = {
            scopeId: 'scope',
            runId: h.runId,
            sessionId: h.assigned.sessionId,
            generation: h.assigned.generation,
            assignmentId: h.assigned.assignmentId,
            processInstanceId: h.assigned.processInstanceId,
            token: h.assigned.token,
            taskId: target === 'review' ? h.ids.a : h.runId,
            attempt: target === 'review' ? 0 : 2,
            provider: 'codex',
            resetsAt,
          };
          const release = () =>
            h.app.inject({
              method: 'POST',
              url: poolInviteContract.quotaRelease.path,
              headers: { authorization: `Bearer ${tokens.contributor}` },
              payload: input,
            });
          const first = await release();
          expect(first.statusCode, first.body).toBe(200);
          expect(Value.Check(poolInviteContract.quotaRelease.outputSchema, first.json())).toBe(
            true,
          );
          expect(first.json()).toMatchObject({
            assignmentId: h.assigned.assignmentId,
            attempt: target === 'review' ? 0 : 2,
            retryCost: 0,
            taskState: 'completed',
            quota: { provider: 'codex', state: 'paused_limit', resetsAt },
          });
          expect(h.service.quotaState(session.poolId, 'codex')).toMatchObject({
            state: 'paused_limit',
            resetsAt,
          });
          const after = h.store.getSharedRun(tenant, h.runId)!;
          expect(
            after.coordination!.invitations.filter(
              (entry) => entry.kind === target && entry.state === 'active',
            ),
          ).toEqual([
            expect.objectContaining({
              attempt: target === 'review' ? 0 : 2,
              ...(target === 'review'
                ? {
                    taskId: h.ids.a,
                    sourceDigest: h.invitation.sourceDigest,
                    checksDigest: h.invitation.checksDigest,
                  }
                : { reviewedIntegrationSha: 'a'.repeat(40) }),
            }),
          ]);
          expect((await release()).json()).toMatchObject({ code: 'STALE_ASSIGNMENT' });
          expect(h.store.getSharedRun(tenant, h.runId)).toEqual(after);
          expect(
            h.store.getSharedRequest(
              tenant,
              'contributor',
              'assignment_failure',
              h.input.requestId,
            ),
          ).toBeUndefined();
        } finally {
          await h.close();
        }
      });
  });
});

it.each([
  ['review', 'standard'],
  ['review', 'pool'],
  ['qa', 'standard'],
  ['qa', 'pool'],
] as const)(
  'retains the %s replay receipt on the %s listener after SQLite service and store restart',
  async (target, listener) => {
    const h = await failureHarness('sqlite', target, listener);
    let restarted: SqliteStore | undefined;
    let app: ReturnType<typeof buildApp> | undefined;
    try {
      const first = await h.post();
      expect(first.statusCode, first.body).toBe(200);
      const after = h.store.getSharedRun(tenant, h.runId);
      await h.app.close();
      h.store.close();
      restarted = new SqliteStore(h.dbPath);
      const services = buildServices(h.services.config, restarted, h.clock);
      const service = new PoolInvitesService({
        coordinatorUrl: 'https://coordinator.example',
        binaryBaseUrl: 'https://artifacts.example/postbox',
        clock: h.clock,
        shared: h.shared,
        bus: services.bus,
        store: restarted,
        verifyGitHubIdentity: async () => null,
      });
      app = buildApp(services);
      if (listener === 'pool') registerPoolJoinRoutes(app, service);
      const replay = await app.inject({
        method: 'POST',
        url: path,
        headers: { authorization: `Bearer ${tokens.contributor}` },
        payload: h.input,
      });
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toEqual(first.json());
      expect(restarted.getSharedRun(tenant, h.runId)).toEqual(after);
    } finally {
      await app?.close();
      restarted?.close();
      await h.close();
    }
  },
);
