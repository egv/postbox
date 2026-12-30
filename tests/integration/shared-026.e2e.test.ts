import { describe, it, expect, vi } from 'vitest';
import { e2eHarness } from '../helpers/shared-026.e2e';
import { createElapsedClockAdvance } from '../helpers/elapsed-clock';
import { envelope, tenant, hash } from '../helpers/shared-026';
import { readFile, access } from 'node:fs/promises';
import { join } from 'node:path';

describe.each([
  ['memory', false, false],
  ['memory', true, false],
  ['sqlite', false, false],
  ['sqlite', true, false],
  ['sqlite', false, true],
  ['sqlite', true, true],
] as const)(
  '%s reversed=%s standalone=%s actual two-supervisor P1',
  (kind, reverse, standalone) => {
    // Standalone supervisors boot tsx subprocesses, including a restart during recovery.
    const supervisorTimeout = standalone ? 30000 : 10000;
    it('discovers the actual planner/work/review graph from private scope-only configuration and independently integrates it', async () => {
      const h = await e2eHarness(kind, reverse, standalone);
      try {
        await h.bootstrap();
        for (const file of Object.values(h.configs)) {
          const config = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
          for (const privateRuntime of [
            'runId',
            'taskId',
            'assignmentId',
            'token',
            'designManifestDigest',
            'designRegistryRevision',
          ])
            expect(config).not.toHaveProperty(privateRuntime);
          expect((config.capabilities as string[]).length).toBeGreaterThan(0);
        }
        const admitted = await h.admit();
        expect(admitted.first.status).toBe(200);
        expect(admitted.second.isError).toBe(false);
        expect(admitted.second.body).toEqual(admitted.first.body);
        const runId = String(admitted.first.body.runId);
        expect(h.store.listTasks(runId)).toHaveLength(0);
        expect(h.store.getSharedRun(tenant, runId)!.planningState).toBe('queued');
        const review = h.hold('b', 'reviewer', 'Implement unit-a');
        const integrationReview = h.hold('b', 'reviewer', 'Integrate unit-a', 0);
        const work = h.hold('a', 'worker', 'Implement unit-a', 0);
        const interrupted = h.hold('b', 'worker', 'Implement unit-b', 0);
        for (const operation of ['claim', 'plan', 'outcome'])
          h.transportFaults.dropResponses.add(operation);
        const a = await h.start('a');
        const b = await h.start('b');
        await vi.waitFor(() => expect(h.store.listTasks(runId)).toHaveLength(3), {
          timeout: supervisorTimeout,
          interval: 20,
        });
        const uncertainProjection = !reverse && !standalone;
        if (uncertainProjection) {
          h.faults.loseIssue = true;
          h.faults.hideCreated = true;
        }
        const projection = await h.pair('reconcile', {
          ...envelope('initial-native-projection'),
          runId,
        });
        expect(projection.first.status).toBe(200);
        expect(projection.second.isError).toBe(false);
        if (uncertainProjection) expect(Number(projection.first.body.uncertain)).toBeGreaterThan(0);
        await vi.waitFor(() => expect(work.observations).toHaveLength(1), {
          timeout: supervisorTimeout,
          interval: 20,
        });
        const workId = String(work.observations[0]!.assignmentId);
        const renewAcrossPeriods = async (assignmentId: string) => {
          if (standalone) return;
          await vi.waitFor(
            () => {
              for (const supervisor of h.supervisors.filter((s) => !s.controller.signal.aborted))
                expect(supervisor.runner.events.some((event) => event.event === 'registered')).toBe(
                  true,
                );
            },
            { timeout: 4000, interval: 10 },
          );
          const initial = (
            await h.rpc('status', {
              contractVersion: '1.0',
              correlationId: 'renewal-baselines',
              runId,
            })
          ).body.leases as Array<Record<string, unknown>>;
          const jobBase = Number(
            initial.find((lease) => lease.assignmentId === assignmentId)!.leaseRevision,
          );
          const plannerBase = Number(
            initial.find((lease) => lease.kind === 'planning')!.leaseRevision,
          );
          const start = h.clock.now().getTime();
          for (let sequence = 1; sequence <= 10; sequence++) {
            h.clock.advanceMs(20000);
            await vi.waitFor(
              async () => {
                const status = await h.rpc('status', {
                  contractVersion: '1.0',
                  correlationId: 'multi-period-renewal',
                  runId,
                });
                const leases = status.body.leases as Array<Record<string, unknown>>;
                expect(
                  Number(leases.find((l) => l.assignmentId === assignmentId)!.leaseRevision),
                ).toBeGreaterThanOrEqual(jobBase + sequence);
                expect(
                  Number(leases.find((l) => l.kind === 'planning')!.leaseRevision),
                ).toBeGreaterThanOrEqual(plannerBase + sequence);
                for (const supervisor of h.supervisors.filter((s) => !s.controller.signal.aborted))
                  expect(
                    supervisor.runner.events.some(
                      (event) =>
                        event.event === 'heartbeat' && event.at === h.clock.now().toISOString(),
                    ),
                  ).toBe(true);
              },
              { timeout: 4000, interval: 10 },
            );
          }
          expect(h.clock.now().getTime() - start).toBeGreaterThan(3 * 60000);
        };
        await renewAcrossPeriods(workId);
        work.release.resolve();
        await vi.waitFor(() => expect(review.observations).toHaveLength(1), {
          timeout: supervisorTimeout,
          interval: 20,
        });
        const waiting = await h.rpc('status', {
          contractVersion: '1.0',
          correlationId: 'awaiting-independent-review',
          runId,
        });
        expect(waiting.status).toBe(200);
        const tasks = waiting.body.tasks as Array<Record<string, unknown>>;
        expect(tasks.find((t) => t.title === 'Unit A')!.state).toBe('awaiting_review');
        expect(tasks.find((t) => t.title === 'Unit B')!.state).toBe('blocked');
        expect(tasks.find((t) => t.title === 'Integration')!.state).toBe('blocked');
        expect(waiting.body.state).toBe('executing');
        await renewAcrossPeriods(String(review.observations[0]!.assignmentId));
        review.release.resolve();
        await vi.waitFor(() => expect(interrupted.observations).toHaveLength(1), {
          timeout: supervisorTimeout,
          interval: 20,
        });
        const partial = await readFile(
          join(h.root, 'b', 'workspace-b', 'src', 'unit-b.mjs'),
          'utf8',
        );
        expect(partial).toContain('attempt 0');
        await vi.waitFor(
          () =>
            expect(
              b.events.some(
                (event) =>
                  event.event === 'acknowledged' &&
                  event.assignmentId === review.observations[0]!.assignmentId,
              ),
            ).toBe(true),
          { timeout: 3000, interval: 10 },
        );
        await h.stop('b');
        const exit = b.events.find(
          (e) =>
            e.event === 'provider_exit' &&
            e.assignmentId === interrupted.observations[0]!.assignmentId,
        );
        expect(exit).toBeDefined();
        const beforeRecovery = (
          await h.rpc('status', {
            contractVersion: '1.0',
            correlationId: 'operator-recovery-input',
            runId,
          })
        ).body;
        const stoppedLease = (beforeRecovery.leases as Array<Record<string, unknown>>).find(
          (l) => l.assignmentId === interrupted.observations[0]!.assignmentId,
        )!;
        const recovered = await h.pair('recover', {
          ...envelope('verified-provider-stop'),
          runId,
          assignmentId: stoppedLease.assignmentId,
          expectedRevision: beforeRecovery.revision,
          expectedLeaseRevision: stoppedLease.leaseRevision,
          proofKind: 'verified_stop',
          proofEvidenceDigest: hash(JSON.stringify(exit)),
          note: 'Operator verified owned fake child exit',
        });
        expect(recovered.first.status).toBe(200);
        expect(recovered.second.isError).toBe(false);
        expect(recovered.second.body).toEqual(recovered.first.body);
        expect(await readFile(join(h.root, 'b', 'workspace-b', 'src', 'unit-b.mjs'), 'utf8')).toBe(
          partial,
        );
        await h.start('b');
        await vi.waitFor(() => expect(integrationReview.observations).toHaveLength(1), {
          timeout: supervisorTimeout,
          interval: 20,
        });
        const integrating = (
          await h.rpc('status', {
            contractVersion: '1.0',
            correlationId: 'integration-review-is-required',
            runId,
          })
        ).body;
        const integrationTasks = integrating.tasks as Array<Record<string, unknown>>;
        expect(
          integrationTasks
            .filter((t) => t.title !== 'Integration')
            .every((t) => t.state === 'accepted'),
        ).toBe(true);
        expect(integrationTasks.find((t) => t.title === 'Integration')!.state).toBe(
          'awaiting_review',
        );
        expect(integrating.state).toBe('executing');
        integrationReview.release.resolve();
        if (uncertainProjection) {
          await vi.waitFor(
            () =>
              expect(
                h.store.getSharedRun(tenant, runId)!.coordination!.reviewBindings,
              ).toHaveLength(3),
            { timeout: 5000, interval: 20 },
          );
          expect(
            (
              await h.rpc('status', {
                contractVersion: '1.0',
                correlationId: 'uncertain-required-projection',
                runId,
              })
            ).body.state,
          ).toBe('executing');
          h.faults.hideCreated = false;
          await h.pair('reconcile', { ...envelope('verified-unknown-create-readback'), runId });
        }
        await vi.waitFor(
          async () => {
            expect(h.errors).toEqual([]);
            const status = await h.rpc('status', {
              contractVersion: '1.0',
              correlationId: 'final-state',
              runId,
            });
            expect(status.body.state).toBe('done');
          },
          { timeout: standalone ? 30000 : 15000, interval: 30 },
        );
        await h.pair('reconcile', { ...envelope('final-dashboard'), runId });
        const metadata = h.store.getSharedRun(tenant, runId)!;
        expect(
          metadata.coordination!.outcomes.filter((o) => o.outcome === 'completed'),
        ).toHaveLength(3);
        expect(metadata.coordination!.reviewBindings).toHaveLength(3);
        for (const binding of metadata.coordination!.reviewBindings) {
          const outcome = metadata.coordination!.outcomes.find(
            (o) => o.taskId === binding.taskId && o.attempt === binding.attempt,
          )!;
          const worker = metadata.coordination!.assignments.find(
            (a) => a.assignmentId === outcome.assignmentId,
          )!;
          expect(binding.reviewerUserId).not.toBe(worker.userId);
          expect(binding.reviewerMemberId).not.toBe(worker.memberId);
          expect(binding.sourceDigest).toBe(outcome.sourceDigest);
        }
        expect(h.comments).toHaveLength(1);
        expect(h.parents.size).toBe(3);
        expect([...h.dependencies.values()].reduce((count, edges) => count + edges.size, 0)).toBe(
          3,
        );
        const dashboard = String(h.comments[0]!.body);
        for (const text of [
          'user-a',
          'user-b',
          'pool-a',
          'pool-b',
          'host-a',
          'host-b',
          'planner #',
          'reviewer #',
          'accepted',
          'SHA256',
          'Updated:',
        ])
          expect(dashboard).toContain(text);
        expect(h.spawner.requests).toEqual([]);
        const session = h.store.getSharedSession(tenant, metadata.memberIdentities[0]!.sessionId)!;
        const beforePresence = h.store.getPresence(tenant, session.actorId);
        const spoof = await fetch(h.legacyUrl + '/v1/presence/heartbeat', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-postbox-actor': session.actorId },
          body: JSON.stringify({ currentActivity: 'SPOOF-PRIVATE-PRESENCE' }),
        });
        expect(spoof.status).toBe(403);
        const legacy = await h.mcp({ tenantId: 'default', actorId: session.actorId }, true);
        expect(
          (
            await legacy.callTool({
              name: 'postbox_heartbeat',
              arguments: { currentActivity: 'SPOOF-PRIVATE-PRESENCE' },
            })
          ).isError,
        ).toBe(true);
        expect(h.store.getPresence(tenant, session.actorId)).toEqual(beforePresence);
        const providers = [...(await h.report('a')), ...(await h.report('b'))];
        expect(JSON.stringify(providers)).not.toMatch(
          /fake-contributor|fake-other|PRIVATE-HOST-SECRET/,
        );
        for (const provider of providers) {
          // libuv adds this runtime locale key on macOS even for env: {}.
          const platformKeys = process.platform === 'darwin' ? ['__CF_USER_TEXT_ENCODING'] : [];
          expect(
            (provider.environmentKeys as string[]).filter((key) => !platformKeys.includes(key)),
          ).toEqual([]);
        }
        expect(dashboard).not.toMatch(/fake-contributor|fake-other|PRIVATE-HOST-SECRET/);
        expect(providers.filter((p) => p.role === 'planner')).toHaveLength(1);
        expect(providers.filter((p) => p.role === 'worker')).toHaveLength(4);
        expect(providers.filter((p) => p.role === 'reviewer')).toHaveLength(3);
        const invitations = h.trace.flatMap((e) => e.deliveries ?? []);
        expect(invitations.some((i) => i.kind === 'planning_request')).toBe(true);
        for (const invitation of invitations.filter((i) =>
          ['planning_request', 'work_available', 'review_available'].includes(String(i.kind)),
        )) {
          expect(invitation).not.toHaveProperty('assignmentId');
          expect(invitation).not.toHaveProperty('token');
          if (invitation.kind === 'planning_request')
            expect(invitation).not.toHaveProperty('taskId');
        }
        for (const claim of h.trace.filter((e) => e.operation === 'claim' && e.status === 200)) {
          const invitation = invitations.find((i) => i.messageId === claim.invitationMessageId)!;
          expect(invitation).toBeDefined();
          expect(claim.correlationId).toBe(invitation.correlationId);
          expect(h.store.getMessage(tenant, String(invitation.messageId))!.correlationId).toBe(
            claim.correlationId,
          );
        }
        const plan = h.trace.find((e) => e.operation === 'plan' && e.status === 200)!;
        expect(plan).toBeDefined();
        expect(plan.designManifestDigest).toBe(h.acceptedDesigns[0]!.receipt.manifestDigest);
        const planRetries = h.trace.filter((e) => e.operation === 'plan' && e.status === 200);
        expect(planRetries.length).toBeGreaterThanOrEqual(2);
        expect(new Set(planRetries.map((p) => p.requestId)).size).toBe(1);
        expect(new Set(planRetries.map((p) => p.requestDigest)).size).toBe(1);
        const planningClaim = h.trace.find(
          (e) =>
            e.operation === 'claim' && e.status === 200 && e.responseIdentity?.kind === 'planning',
        )!;
        const authority = planningClaim.responseIdentity!.designAuthorization as Record<
          string,
          unknown
        >;
        for (const key of [
          'assignmentId',
          'runId',
          'sessionId',
          'generation',
          'processInstanceId',
          'planningAttempt',
        ] as const)
          expect(plan[key]).toBe(planningClaim.responseIdentity![key]);
        expect(plan.tokenFingerprint).toBe(planningClaim.tokenFingerprint);
        expect(plan.designManifestDigest).toBe(authority.manifestDigest);
        expect(plan.designReviewReceiptId).toBe(authority.receiptId);
        expect(plan.expectedDesignRegistryRevision).toBe(authority.registryRevision);
        expect(
          h.trace.some(
            (e) =>
              e.operation === 'status' &&
              e.subject === 'a' &&
              e.statusRevision === plan.expectedRevision,
          ),
        ).toBe(true);
        expect(h.transportFaults.dropResponses.size).toBe(0);
        const actorCredential = h.shared.credentials.find(
          (credential) => credential.poolId === 'pool-a',
        )!;
        const audit = h.store.getSharedRequest(
          tenant,
          actorCredential.id,
          'plan',
          plan.requestId!,
        )!;
        expect(audit.correlationId).toBe(plan.correlationId);
        expect((audit.response as Record<string, unknown>).runId).toBe(runId);
        expect(
          metadata
            .projection!.intents.filter((intent) => ['issue', 'dashboard'].includes(intent.kind))
            .every((intent) => intent.marker.includes(runId)),
        ).toBe(true);
        for (const intent of metadata.projection!.intents.filter((intent) => intent.taskId))
          expect(metadata.taskLabels[intent.taskId!]).toBeDefined();
        await vi.waitFor(
          () => {
            expect(
              a.events.filter((e) => e.event === 'acknowledged').length,
            ).toBeGreaterThanOrEqual(4);
            expect(
              h.supervisors
                .filter((s) => s.host === 'b')
                .flatMap((s) => s.runner.events)
                .filter((e) => e.event === 'acknowledged').length,
            ).toBeGreaterThanOrEqual(3);
            const events = h.supervisors.flatMap((supervisor) => supervisor.runner.events);
            for (const assignment of metadata.coordination!.assignments.filter((assignment) =>
              ['completed', 'reviewed'].includes(assignment.state),
            ))
              expect(
                events.some(
                  (event) =>
                    event.event === 'acknowledged' &&
                    event.assignmentId === assignment.assignmentId,
                ),
              ).toBe(true);
          },
          { timeout: 5000, interval: 20 },
        );
        await h.stop('a');
        await h.stop('b');
        await h.pair('reconcile', { ...envelope('quiescent-terminal-projection'), runId });
        const writes = () =>
          h.calls.filter(
            (call) => call.path.startsWith('/repos/') && ['POST', 'PATCH'].includes(call.method),
          ).length;
        const beforeCoalescedRead = writes();
        const beforeRevision = h.store.getCrewRevision(tenant, runId);
        await h.pair('reconcile', { ...envelope('fresh-unchanged-projection'), runId });
        expect.soft(h.store.getCrewRevision(tenant, runId)).toBe(beforeRevision);
        expect(writes()).toBe(beforeCoalescedRead);
        if (standalone) {
          await h.stop('a');
          await h.stop('b');
          const before = (
            await h.rpc('status', {
              contractVersion: '1.0',
              correlationId: 'before-process-reopen',
              runId,
            })
          ).body;
          await h.restartStandalone();
          const after = (
            await h.rpc('status', {
              contractVersion: '1.0',
              correlationId: 'after-process-reopen',
              runId,
            })
          ).body;
          expect(after.runId).toBe(runId);
          expect(after.state).toBe('done');
          expect(after.tasks).toEqual(before.tasks);
          expect(h.launches).toHaveLength(2);
          expect(h.calls.some((c) => c.path === '/app/installations/10/access_tokens')).toBe(true);
        }
      } finally {
        await h.close();
      }
    }, 120000);
  },
);

describe.each([
  ['memory', false, false],
  ['memory', true, false],
  ['sqlite', false, false],
  ['sqlite', true, false],
  ['sqlite', false, true],
  ['sqlite', true, true],
] as const)(
  '%s reverse=%s standalone=%s A42 automatic scope-only supervisors',
  (kind, reverse, standalone) => {
    it('discovers an automatically admitted zero-run parent and independently reviews and integrates actual source/check bytes', async () => {
      const h = await e2eHarness(kind, reverse, standalone, true);
      try {
        expect(h.store.listSharedRuns(tenant)).toEqual([]);
        for (const file of Object.values(h.configs)) {
          const config = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
          expect((config.capabilities as string[]).length).toBeGreaterThan(0);
          for (const key of [
            'runId',
            'taskId',
            'assignmentId',
            'token',
            'designManifestDigest',
            'designRegistryRevision',
          ])
            expect(config).not.toHaveProperty(key);
        }
        await h.bootstrap();
        const advance = standalone ? () => {} : createElapsedClockAdvance(h.clock);
        await vi.waitFor(
          () => {
            advance();
            expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
          },
          { timeout: 10000, interval: 40 },
        );
        const admitted = h.store.listSharedRuns(tenant)[0]!,
          runId = admitted.runId;
        expect(admitted.parentIssueId).toBe('30');
        expect(h.store.listTasks(runId)).toEqual([]);
        expect(admitted.coordination!.invitations).toHaveLength(1);
        const invitation = admitted.coordination!.invitations[0]!;
        expect(h.store.getMessage(tenant, invitation.messageId)).toBeDefined();
        const admission = h.store.getSharedRequest(
          tenant,
          'operator',
          'admit',
          h.store.getMessage(tenant, invitation.messageId)!.correlationId,
        )!;
        expect(admission).toBeDefined();
        expect(admission.requestId).toMatch(/^watch-[a-f0-9]{64}$/);
        const firstReview = h.hold('b', 'reviewer', 'Implement unit-a', 0);
        const integrationReview = h.hold('b', 'reviewer', 'Integrate unit-a', 0);
        await h.start('a');
        await h.start('b');
        await vi.waitFor(
          () => {
            advance();
            expect(firstReview.observations).toHaveLength(1);
          },
          { timeout: 20000, interval: 40 },
        );
        const before = (
          await h.rpc('status', {
            contractVersion: '1.0',
            correlationId: 'automatic-first-review',
            runId,
          })
        ).body;
        const tasks = before.tasks as Array<Record<string, unknown>>;
        expect(tasks.find((t) => t.title === 'Unit A')!.state).toBe('awaiting_review');
        expect(tasks.find((t) => t.title === 'Unit B')!.state).toBe('blocked');
        expect(tasks.find((t) => t.title === 'Integration')!.state).toBe('blocked');
        firstReview.release.resolve();
        await vi.waitFor(
          () => {
            advance();
            expect(integrationReview.observations).toHaveLength(1);
          },
          { timeout: 20000, interval: 40 },
        );
        const integration = (
          await h.rpc('status', {
            contractVersion: '1.0',
            correlationId: 'automatic-integration-review',
            runId,
          })
        ).body;
        expect(
          (integration.tasks as Array<Record<string, unknown>>)
            .filter((t) => t.title !== 'Integration')
            .every((t) => t.state === 'accepted'),
        ).toBe(true);
        expect(integration.state).toBe('executing');
        integrationReview.release.resolve();
        await vi.waitFor(
          async () => {
            advance();
            expect(h.errors).toEqual([]);
            expect(
              (
                await h.rpc('status', {
                  contractVersion: '1.0',
                  correlationId: 'automatic-terminal-state',
                  runId,
                })
              ).body.state,
            ).toBe('done');
          },
          { timeout: 20000, interval: 40 },
        );
        await vi.waitFor(
          () => {
            advance();
            expect(String(h.comments[0]?.body)).toContain('State: done');
          },
          { timeout: 10000, interval: 40 },
        );
        const metadata = h.store.getSharedRun(tenant, runId)!;
        expect(
          metadata.coordination!.outcomes.filter((o) => o.outcome === 'completed'),
        ).toHaveLength(3);
        expect(metadata.coordination!.reviewBindings).toHaveLength(3);
        for (const review of metadata.coordination!.reviewBindings) {
          const outcome = metadata.coordination!.outcomes.find(
            (o) => o.taskId === review.taskId && o.attempt === review.attempt,
          )!;
          const worker = metadata.coordination!.assignments.find(
            (a) => a.assignmentId === outcome.assignmentId,
          )!;
          expect(review.reviewerMemberId).not.toBe(worker.memberId);
          expect(review.reviewerUserId).not.toBe(worker.userId);
          expect(review.sourceDigest).toBe(outcome.sourceDigest);
        }
        expect(h.comments).toHaveLength(1);
        expect(h.parents.size).toBe(3);
        expect(
          [...h.dependencies.values()].reduce((sum, dependencies) => sum + dependencies.size, 0),
        ).toBe(3);
        for (const text of [
          'user-a',
          'user-b',
          'pool-a',
          'pool-b',
          'host-a',
          'host-b',
          'accepted',
          'SHA256',
          'Updated:',
        ])
          expect(String(h.comments[0]!.body)).toContain(text);
        const proposals = h.trace.filter((e) => e.operation === 'plan' && e.status === 200);
        expect(proposals.length).toBeGreaterThan(0);
        const planning = h.trace.find(
          (e) =>
            e.operation === 'claim' && e.status === 200 && e.responseIdentity?.kind === 'planning',
        )!;
        const authority = planning.responseIdentity!.designAuthorization as Record<string, unknown>;
        expect(proposals[0]!.designManifestDigest).toBe(authority.manifestDigest);
        expect(proposals[0]!.designReviewReceiptId).toBe(authority.receiptId);
        expect(proposals[0]!.expectedDesignRegistryRevision).toBe(authority.registryRevision);
        expect(h.trace.filter((e) => e.operation === 'admit')).toEqual([]);
        const providers = [...(await h.report('a')), ...(await h.report('b'))];
        expect(providers.filter((p) => p.role === 'planner')).toHaveLength(1);
        expect(providers.filter((p) => p.role === 'worker')).toHaveLength(3);
        expect(providers.filter((p) => p.role === 'reviewer')).toHaveLength(3);
        expect(h.spawner.requests).toEqual([]);
        await vi.waitFor(
          () => {
            for (const assignment of metadata.coordination!.assignments.filter((a) =>
              ['completed', 'reviewed'].includes(a.state),
            ))
              expect(
                h.supervisors
                  .flatMap((s) => s.runner.events)
                  .some(
                    (e) => e.event === 'acknowledged' && e.assignmentId === assignment.assignmentId,
                  ),
              ).toBe(true);
          },
          { timeout: 5000, interval: 20 },
        );
        await h.stop('a');
        await h.stop('b');
        if (standalone) {
          await h.restartStandalone();
          const status = (
            await h.rpc('status', {
              contractVersion: '1.0',
              correlationId: 'automatic-reopen',
              runId,
            })
          ).body;
          expect(status.state).toBe('done');
          expect(h.store.listSharedRuns(tenant)).toHaveLength(1);
          expect(h.store.getSharedRun(tenant, runId)!.coordination!.reviewBindings).toEqual(
            metadata.coordination!.reviewBindings,
          );
        }
      } finally {
        await h.close();
      }
    }, 90000);
  },
);

describe.each(['memory', 'sqlite'] as const)('%s autonomous trusted planning denial', (kind) => {
  it.each(['missing', 'disabled', 'wrong-scope'] as const)(
    'rejects %s registry authorization before provider launch or plan effects',
    async (failure) => {
      const h = await e2eHarness(kind);
      try {
        await h.bootstrap();
        const admitted = await h.admit();
        expect(admitted.first.status).toBe(200);
        const runId = String(admitted.first.body.runId);
        if (failure === 'missing') Object.assign(h.shared, { acceptedDesigns: [] });
        else if (failure === 'disabled') h.acceptedDesigns[0]!.enabled = false;
        else h.acceptedDesigns[0]!.authorizedScopeIds = ['another-scope'];
        const runner = await h.start('a');
        await vi.waitFor(
          () =>
            expect(
              runner.events.some(
                (e) => e.event === 'claim_rejected' && e.code === 'DESIGN_NOT_ACCEPTED',
              ),
            ).toBe(true),
          { timeout: 5000, interval: 20 },
        );
        expect(runner.events.some((e) => e.event === 'provider_started')).toBe(false);
        await expect(access(h.reports.a!)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(h.store.listTasks(runId)).toHaveLength(0);
        expect(h.store.getSharedRun(tenant, runId)!.coordination!.assignments).toHaveLength(0);
        expect(h.spawner.requests).toHaveLength(0);
      } finally {
        await h.close();
      }
    },
  );
});
