import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostboxError } from '../../src/domain/errors';
import type {
  SharedAssignmentRecord,
  SharedCredential,
  SharedGitHubAdapter,
  SharedGitHubExtendedApi,
  SharedRecoverInput,
} from '../../src/domain/shared';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import type { SharedDelivery } from '../../src/services/shared/shared-delivery';
import type { SharedLeases } from '../../src/services/shared/shared-leases';
import { pactHarness } from '../helpers/cross-crew-pact-059';
import { envelope, hash, tenant, tokens } from '../helpers/shared-026';

interface DeliveryFacade {
  delivery: SharedDelivery;
  leases: SharedLeases<unknown>;
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
}

describe.each(['memory', 'sqlite'] as const)(
  '%s delivery revalidation terminal recovery',
  (kind) => {
    let h: Awaited<ReturnType<typeof pactHarness>>;
    afterEach(async () => {
      vi.restoreAllMocks();
      await h?.close();
    });

    async function setup(
      terminal: 'merged' | 'closed',
      recorded: boolean,
      recovery: 'revalidation' | 'preparation' | 'confirmed' = 'revalidation',
    ) {
      h = await pactHarness(kind);
      const now = h.clock.now().toISOString();
      const headSha = 'b'.repeat(40);
      const metadata = h.store.getSharedRun(tenant, h.older)!;
      const planning = metadata.coordination!.assignments.find(
        (entry) => entry.kind === 'planning',
      )!;
      planning.state = 'completed';
      const qa: SharedAssignmentRecord = {
        ...planning,
        assignmentId: 'revalidation-qa',
        kind: 'qa',
        attempt: 1,
        state: 'active',
        processInstanceId: 'still-running-qa-process',
        invitationMessageId: 'revalidation-qa-invitation',
        reviewedIntegrationSha: headSha,
      };
      delete qa.planningAttempt;
      delete qa.designAuthorization;
      metadata.coordination!.assignments.push(qa);
      metadata.coordination!.invitations.push({
        messageId: qa.invitationMessageId,
        mailboxActorId: 'qa-mailbox',
        kind: 'qa',
        state: 'claimed',
        eligibilityGeneration: 1,
        attempt: qa.attempt,
        reviewedIntegrationSha: headSha,
        assignmentId: qa.assignmentId,
        sessionId: qa.sessionId,
      });
      Object.assign(metadata, {
        stage: 'in_qa',
        planningState: 'complete',
        qaStage: 'required',
        qaState: 'in_qa',
        qaAttempt: 1,
        reviewedIntegrationSha: headSha,
        reviewedIntegrationTreeSha: 'c'.repeat(40),
        deliveryRevalidationSha: headSha,
      });
      metadata.qaReports = [
        {
          runId: h.older,
          attempt: 0,
          reviewedIntegrationSha: 'a'.repeat(40),
          verdict: 'QA_PASS',
          criteriaChecks: [{ criterion: 'prior revision', passed: true }],
          commandEvidence: [{ command: 'test', exitCode: 0, evidence: 'old revision only' }],
          findings: [],
        },
      ];
      metadata.deliveryPr = {
        runId: h.older,
        prNumber: 42,
        prUrl: 'https://github.com/owner/repo/pull/42',
        headBranch: 'postbox/run-' + h.older,
        headSha,
        baseBranch: 'main',
        updatedAt: now,
        ...(recorded
          ? terminal === 'merged'
            ? { mergedAt: now, mergeCommitSha: 'd'.repeat(40) }
            : { closedAt: now }
          : {}),
      };
      metadata.projection ??= { parentIssueNumber: 30, tasks: {}, intents: [] };
      metadata.projection.tasks[h.taskId(h.older)] = {
        issueNumber: 99,
        substantial: true,
        marker: 'terminal-revalidation-child',
      };
      if (recovery !== 'revalidation') {
        delete metadata.deliveryRevalidationSha;
        const satisfiedSha = 'e'.repeat(40);
        h.store.putCrossCrewDependency({
          tenantId: tenant,
          scopeId: 'scope',
          depId: 'pending-delivery-preparation',
          dependentRunId: h.older,
          upstreamRunId: 'preparation-peer',
          gitMode: 'rebase_onto_peer',
          state: 'satisfied',
          satisfiedSha,
          createdAt: now,
          updatedAt: now,
        });
        h.store.upsertRunGitState({
          tenantId: tenant,
          crewRunId: h.older,
          baseBranch: 'main',
          baseSha: 'a'.repeat(40),
          integrationBranch: metadata.deliveryPr.headBranch,
          integrationSha: headSha,
          peerPreparations: [
            {
              depId: 'pending-delivery-preparation',
              satisfiedSha,
              expectedIntegrationSha: headSha,
              state: recovery === 'confirmed' ? 'confirmed' : 'prepared',
              ...(recovery === 'confirmed' ? { integratedSha: headSha } : {}),
              updatedAt: now,
            },
          ],
          updatedAt: now,
        });
      }
      h.store.putSharedRun(metadata);
      h.store.updateCrewRun({ ...h.store.getCrewRun(tenant, h.older)!, state: 'executing' });
      for (const task of h.store.listTasks(h.older))
        h.store.updateTask({ ...task, state: 'completed' });
      for (const gitMode of ['wait_only', 'rebase_onto_peer'] as const)
        h.store.putCrossCrewDependency({
          tenantId: tenant,
          scopeId: 'scope',
          depId: 'terminal-' + gitMode,
          dependentRunId: h.newer,
          upstreamRunId: h.older,
          gitMode,
          state: 'waiting',
          createdAt: now,
          updatedAt: now,
        });
      const getPullRequestStatus = vi.fn<
        NonNullable<SharedGitHubExtendedApi['getPullRequestStatus']>
      >(async () => ({
        number: 42,
        url: metadata.deliveryPr!.prUrl,
        headBranch: metadata.deliveryPr!.headBranch,
        headSha,
        baseBranch: 'main',
        state: 'closed',
        merged: terminal === 'merged',
        ...(terminal === 'merged' ? { mergeCommitSha: 'd'.repeat(40) } : {}),
      }));
      const mergePullRequestIfReady =
        vi.fn<NonNullable<SharedGitHubExtendedApi['mergePullRequestIfReady']>>();
      const updateIssue = vi.fn<NonNullable<SharedGitHubAdapter['updateIssue']>>();
      const getIntegrationRevision = vi.fn(async () => {
        throw new PostboxError('NOT_FOUND', 'integration branch deleted after PR terminal event');
      });
      Object.assign(h.config.github!, {
        getIntegrationRevision,
        getPullRequestStatus,
        mergePullRequestIfReady,
        updateIssue,
      });
      h.config.autoMergePullRequests = recovery !== 'confirmed';
      h.restart();
      const internal = h.service as unknown as DeliveryFacade;
      const credential = h.config.credentials.find((entry) => entry.id === 'operator')!;
      const authorize = () => ({ ...internal.boundRun(credential, h.older), credential });
      const reconcile = () =>
        internal.delivery.reconcileDeliveryPullRequest(authorize, 'terminal-revalidation');
      const read = () => h.store.getSharedRun(tenant, h.older)!;
      return {
        qa,
        getIntegrationRevision,
        metadata,
        read,
        reconcile,
        internal,
        authorize,
        getPullRequestStatus,
        mergePullRequestIfReady,
        updateIssue,
      };
    }

    it.each(
      (['auto-merge', 'external merge'] as const).flatMap((merge) =>
        (['required', 'run off', 'scope off'] as const).map((qaPolicy) => ({ merge, qaPolicy })),
      ),
    )(
      'preserves delivery after unchanged peer confirmation with QA $qaPolicy on $merge',
      async ({ merge, qaPolicy }) => {
        const f = await setup('merged', false, 'confirmed');
        h.config.autoMergePullRequests = true;
        const metadata = f.read();
        metadata.stage = 'in_dev';
        metadata.waitReason = 'waiting_on_peer_run';
        metadata.qaState = 'passed';
        metadata.qaReports![0]!.attempt = metadata.qaAttempt!;
        metadata.qaReports![0]!.reviewedIntegrationSha = metadata.deliveryPr!.headSha;
        metadata.coordination!.assignments.find(
          (entry) => entry.assignmentId === f.qa.assignmentId,
        )!.state = 'completed';
        metadata.coordination!.invitations.find(
          (entry) => entry.messageId === f.qa.invitationMessageId,
        )!.state = 'retired';
        if (qaPolicy !== 'required') {
          if (qaPolicy === 'run off') metadata.qaStage = 'off';
          else {
            delete metadata.qaStage;
            const scope = h.store.getSharedScope(tenant, 'scope')!;
            h.store.putSharedScope({ ...scope, qaStage: 'off' });
          }
          metadata.qaState = 'idle';
          delete metadata.qaAttempt;
          delete metadata.reviewedIntegrationSha;
          delete metadata.reviewedIntegrationTreeSha;
          delete metadata.qaReports;
          metadata.coordination!.assignments = metadata.coordination!.assignments.filter(
            (entry) => entry.assignmentId !== f.qa.assignmentId,
          );
          metadata.coordination!.invitations = metadata.coordination!.invitations.filter(
            (entry) => entry.messageId !== f.qa.invitationMessageId,
          );
        }
        h.store.putSharedRun(metadata);
        const authorized = vi.fn();
        f.mergePullRequestIfReady.mockImplementation(async (_scope, _input, authorize) => {
          authorize!();
          authorized();
          return { merged: false, reason: 'checks_pending' };
        });
        f.getPullRequestStatus.mockResolvedValueOnce({
          number: metadata.deliveryPr!.prNumber,
          url: metadata.deliveryPr!.prUrl,
          headBranch: metadata.deliveryPr!.headBranch,
          headSha: metadata.deliveryPr!.headSha,
          baseBranch: 'main',
          state: 'open',
          merged: false,
        });

        await f.reconcile();
        expect(f.mergePullRequestIfReady).toHaveBeenCalledOnce();
        expect(f.mergePullRequestIfReady).toHaveBeenCalledWith(
          expect.objectContaining({ scopeId: 'scope' }),
          {
            prNumber: metadata.deliveryPr!.prNumber,
            expectedHeadSha: metadata.deliveryPr!.headSha,
            mergeMethod: 'squash',
          },
          expect.any(Function),
        );
        expect(authorized).toHaveBeenCalledOnce();
        expect(h.store.getCrewRun(tenant, h.older)!.state).toBe('executing');
        expect(f.read()).toEqual(metadata);

        h.config.autoMergePullRequests = merge === 'auto-merge';
        f.mergePullRequestIfReady.mockImplementationOnce(async (_scope, _input, authorize) => {
          authorize!();
          return { merged: true, sha: 'd'.repeat(40) };
        });
        await f.reconcile();
        const current = f.read();
        expect(h.store.getCrewRun(tenant, h.older)!.state).toBe('done');
        expect(current).toMatchObject({
          stage: 'delivered',
          waitReason: 'none',
          deliveryPr: { mergedAt: expect.any(String), mergeCommitSha: 'd'.repeat(40) },
        });
        expect(current.qaState).toBe(metadata.qaState);
        expect(current.qaAttempt).toBe(metadata.qaAttempt);
        expect(current.reviewedIntegrationSha).toBe(metadata.reviewedIntegrationSha);
        expect(current.reviewedIntegrationTreeSha).toBe(metadata.reviewedIntegrationTreeSha);
        expect(current.qaReports).toEqual(metadata.qaReports);
        expect(current.ownerNeeded).not.toBe(true);
        expect(current.waitReason).not.toBe('waiting_on_operator_triage');
        expect(current.deliveryRevalidationSha).toBeUndefined();
        expect(current.reconciliation?.decisions['delivery-revalidation']).toBeUndefined();
        for (const gitMode of ['wait_only', 'rebase_onto_peer'] as const)
          expect(
            h.store.getCrossCrewDependency(tenant, 'scope', 'terminal-' + gitMode),
          ).toMatchObject({
            state: 'satisfied',
            satisfiedSha: 'd'.repeat(40),
          });
        expect(f.updateIssue).toHaveBeenCalledWith(
          expect.objectContaining({ scopeId: 'scope' }),
          99,
          { state: 'closed' },
          expect.any(Function),
        );
        const dependencies = h.store.listCrossCrewDependencies(tenant, 'scope');
        h.restart();
        await f.reconcile();
        await f.internal.delivery.advanceDelivery(
          f.authorize,
          'confirmed-delivery-replay',
          'reconcile',
        );
        expect(f.read()).toEqual(current);
        expect(h.store.getCrewRun(tenant, h.older)!.state).toBe('done');
        expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(dependencies);
        expect(f.mergePullRequestIfReady).toHaveBeenCalledTimes(merge === 'auto-merge' ? 2 : 1);
        expect(f.getPullRequestStatus).toHaveBeenCalledTimes(merge === 'auto-merge' ? 1 : 2);
        expect(f.updateIssue).toHaveBeenCalledOnce();
        expect(f.getIntegrationRevision).not.toHaveBeenCalled();
      },
    );

    it.each(['executing', 'absent'] as const)(
      'releases an ordinary merged QA workspace with an %s run and no peer recovery',
      async (state) => {
        const f = await setup('merged', true);
        const metadata = f.read();
        delete metadata.deliveryRevalidationSha;
        // Completed planning and unfinished QA can be residual terminal state.
        // An unrelated receipt alone does not establish a pending peer recovery.
        h.store.upsertRunGitState({
          tenantId: tenant,
          crewRunId: h.older,
          baseBranch: 'main',
          baseSha: 'a'.repeat(40),
          integrationBranch: metadata.deliveryPr!.headBranch,
          integrationSha: metadata.deliveryPr!.headSha,
          peerPreparations: [
            {
              depId: 'unrelated-historical-peer',
              satisfiedSha: 'e'.repeat(40),
              expectedIntegrationSha: 'a'.repeat(40),
              integratedSha: metadata.deliveryPr!.headSha,
              state: 'confirmed',
              updatedAt: h.clock.now().toISOString(),
            },
          ],
          updatedAt: h.clock.now().toISOString(),
        });
        metadata.coordination!.quarantines.push({
          assignmentId: f.qa.assignmentId,
          scopeId: metadata.scopeId,
          poolId: f.qa.poolId,
          hostId: f.qa.hostId,
          workspaceId: f.qa.workspaceId,
          reason: 'lease expired; explicit recovery required',
        });
        h.store.putSharedRun(metadata);
        const contributor = h.config.credentials.find((row) => row.id === 'contributor')!;
        const chooseOldWorkspace = () =>
          f.internal.leases.chooseWorkspace(
            f.internal.boundRun(contributor, h.newer),
            {
              ...h.store.getSharedSession(tenant, h.session.sessionId)!,
              workspaceIds: [f.qa.workspaceId],
            },
            contributor,
            'work',
            h.taskId(h.newer),
          );
        expect(chooseOldWorkspace).toThrow('no safe granted workspace available');
        if (state === 'absent') {
          const getCrewRun = h.store.getCrewRun.bind(h.store);
          vi.spyOn(h.store, 'getCrewRun').mockImplementation((tenantId, runId) =>
            runId === h.older ? undefined : getCrewRun(tenantId, runId),
          );
        }

        h.store.transaction(() => f.internal.leases.observeLeases(f.read()));

        const cleaned = f.read();
        expect(cleaned.planningState).toBe('complete');
        expect(
          cleaned.coordination!.assignments.find((row) => row.assignmentId === f.qa.assignmentId),
        ).toMatchObject({ state: 'fenced' });
        expect(h.store.getCrewMember(tenant, f.qa.memberId)?.state).toBe('finished');
        expect(cleaned.coordination!.quarantines).toEqual([]);
        expect(chooseOldWorkspace()).toBe(f.qa.workspaceId);
        h.store.transaction(() => f.internal.leases.observeLeases(f.read()));
        expect(f.read()).toEqual(cleaned);
      },
    );

    it.each(['done', 'stopped'] as const)(
      'releases an isolated superseded QA workspace after the run becomes %s without reopening work',
      async (state) => {
        const f = await setup('merged', false);
        const grant = h.store.listSharedGrants(tenant, 'scope')[0]!;
        h.store.putSharedGrant({ ...grant, roles: [...grant.roles, 'qa'] });
        h.store.transaction(() => {
          const context = f.authorize();
          const assignment = context.coordination.assignments.find(
            (row) => row.assignmentId === f.qa.assignmentId,
          )!;
          f.internal.leases.fenceAssignment(
            context,
            assignment,
            'integration_changed',
            h.clock.now().toISOString(),
          );
          context.metadata.qaState = 'idle';
          context.metadata.qaAttempt = 2;
          h.store.putSharedRun(context.metadata);
        });
        const recover = (requestId: string): SharedRecoverInput => ({
          ...envelope(requestId),
          contractVersion: '1.0',
          runId: h.older,
          assignmentId: f.qa.assignmentId,
          expectedRevision: h.store.getCrewRevision(tenant, h.older),
          expectedLeaseRevision: f.qa.leaseRevision,
          proofKind: 'verified_stop',
          proofEvidenceDigest: hash('operator verified exact superseded QA process termination'),
          note: 'Release the original workspace after verifying process termination',
        });
        const isolate = {
          ...recover('isolate-superseded-qa'),
          proofKind: 'isolated_workspace' as const,
          replacementWorkspaceId: 'worker',
        };
        await h.service.execute('recover', tokens.operator, isolate);
        const isolated = f.read();
        const original = isolated.coordination!.assignments.find(
          (row) => row.assignmentId === f.qa.assignmentId,
        )!;
        expect(original).toMatchObject({
          state: 'fenced',
          recoveredByRequestId: isolate.requestId,
        });
        expect(isolated.coordination!.quarantines).toContainEqual(
          expect.objectContaining({
            assignmentId: f.qa.assignmentId,
            reason: 'integration_changed',
          }),
        );
        h.store.updateCrewRun({ ...h.store.getCrewRun(tenant, h.older)!, state });
        isolated.qaState = 'passed';
        if (state === 'done') isolated.stage = 'delivered';
        delete isolated.deliveryRevalidationSha;
        h.store.putSharedRun(isolated);
        h.clock.advanceMs(1000);
        h.store.transaction(() => f.internal.leases.observeLeases(f.read()));
        h.restart();
        const current = f.read();
        const run = h.store.getCrewRun(tenant, h.older);
        const tasks = h.store.listTasks(h.older);
        const contributor = h.config.credentials.find((row) => row.id === 'contributor')!;
        const chooseOldWorkspace = () =>
          f.internal.leases.chooseWorkspace(
            f.internal.boundRun(contributor, h.newer),
            {
              ...h.store.getSharedSession(tenant, h.session.sessionId)!,
              workspaceIds: [f.qa.workspaceId],
            },
            contributor,
            'work',
            h.taskId(h.newer),
          );
        expect(chooseOldWorkspace).toThrow('no safe granted workspace available');
        await expect(
          h.service.execute('recover', tokens.operator, {
            ...isolate,
            requestId: 'repeat-isolation',
            expectedRevision: h.store.getCrewRevision(tenant, h.older),
          }),
        ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
        const stop = {
          ...recover('verified-stop-after-isolation'),
          ...(state === 'stopped' ? { replacementWorkspaceId: 'worker' } : {}),
        };
        for (const field of ['expectedRevision', 'expectedLeaseRevision'] as const)
          await expect(
            h.service.execute('recover', tokens.operator, {
              ...stop,
              requestId: 'stale-stop-' + field,
              [field]: stop[field] + 1,
            }),
          ).rejects.toMatchObject({ code: 'STALE_REVISION' });
        await expect(
          h.service.execute('recover', tokens.operator, {
            ...stop,
            requestId: 'stop-with-different-replacement',
            replacementWorkspaceId: 'planner-2',
          }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(f.read()).toEqual(current);
        const result = await h.service.execute('recover', tokens.operator, stop);
        const released = f.read();
        expect(released).toEqual({
          ...current,
          coordination: {
            ...current.coordination,
            quarantines: current.coordination!.quarantines.filter(
              (row) => row.assignmentId !== f.qa.assignmentId,
            ),
            recoveries: [
              ...current.coordination!.recoveries,
              {
                requestId: stop.requestId,
                assignmentId: f.qa.assignmentId,
                processInstanceId: f.qa.processInstanceId,
                userId: 'operator',
                proofKind: 'verified_stop',
                proofEvidenceDigest: stop.proofEvidenceDigest,
                ...(stop.replacementWorkspaceId
                  ? { replacementWorkspaceId: stop.replacementWorkspaceId }
                  : {}),
                at: h.clock.now().toISOString(),
              },
            ],
          },
        });
        expect(chooseOldWorkspace()).toBe(f.qa.workspaceId);
        expect(h.store.getCrewRun(tenant, h.older)).toEqual(run);
        expect(h.store.listTasks(h.older)).toEqual(tasks);
        expect(await h.service.execute('recover', tokens.operator, stop)).toEqual(result);
        expect(f.read()).toEqual(released);
        await expect(
          h.service.execute('recover', tokens.operator, recover('duplicate-release')),
        ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
      },
    );

    it.each(
      (['merged', 'closed'] as const).flatMap((terminal) =>
        [false, true].flatMap((recorded) =>
          (['reconcile', 'advance'] as const).flatMap((entrypoint) =>
            (['revalidation', 'preparation', 'confirmed'] as const).map((recovery) => ({
              terminal,
              recorded,
              entrypoint,
              recovery,
            })),
          ),
        ),
      ),
    )(
      'stops reopened $recovery without accepting unfinished QA on $terminal via $entrypoint (recorded: $recorded)',
      async ({ terminal, recorded, entrypoint, recovery }) => {
        const f = await setup(terminal, recorded, recovery);
        expect(h.store.getCrewRun(tenant, h.older)!.state).toBe('executing');
        expect(f.read().planningState).toBe('complete');
        if (recovery !== 'revalidation') expect(f.read().deliveryRevalidationSha).toBeUndefined();
        const tasks = h.store.listTasks(h.older);
        const reports = f.read().qaReports;
        h.clock.advanceMs(1000);
        if (recorded) h.store.transaction(() => f.internal.leases.observeLeases(f.read()));
        if (entrypoint === 'advance')
          await f.internal.delivery.advanceDelivery(
            f.authorize,
            'terminal-before-branch-read',
            'reconcile',
          );
        else await f.reconcile();
        const current = f.read();
        expect(h.store.getCrewRun(tenant, h.older)!.state).toBe('stopped');
        expect(current).toMatchObject({
          ownerNeeded: true,
          waitReason: 'waiting_on_operator_triage',
          qaStage: 'required',
          qaState: 'idle',
          qaAttempt: 2,
        });
        expect(current.deliveryRevalidationSha).toBeUndefined();
        expect(current.reviewedIntegrationSha).toBeUndefined();
        expect(current.reviewedIntegrationTreeSha).toBeUndefined();
        expect(current.qaReports).toEqual(reports);
        expect(current.reconciliation?.decisions['delivery-revalidation']).toEqual(
          expect.any(String),
        );
        expect(current.deliveryPr?.[terminal === 'merged' ? 'mergedAt' : 'closedAt']).toBeTruthy();
        expect(
          current.coordination!.assignments.find(
            (entry) => entry.assignmentId === f.qa.assignmentId,
          ),
        ).toMatchObject({ state: 'fenced' });
        expect(current.coordination!.quarantines).toContainEqual(
          expect.objectContaining({
            assignmentId: f.qa.assignmentId,
            workspaceId: f.qa.workspaceId,
            poolId: f.qa.poolId,
            hostId: f.qa.hostId,
          }),
        );
        expect(
          current.coordination!.invitations.find(
            (entry) => entry.messageId === f.qa.invitationMessageId,
          ),
        ).toMatchObject({ state: 'retired' });
        expect(h.store.listTasks(h.older)).toEqual(tasks);
        expect(f.mergePullRequestIfReady).not.toHaveBeenCalled();
        expect(f.updateIssue).not.toHaveBeenCalled();
        expect(f.getIntegrationRevision).not.toHaveBeenCalled();
        for (const gitMode of ['wait_only', 'rebase_onto_peer'] as const) {
          const dep = h.store.getCrossCrewDependency(tenant, 'scope', 'terminal-' + gitMode)!;
          expect(dep.state).toBe(
            terminal === 'closed' && gitMode === 'wait_only' ? 'cancelled' : 'upstream_failed',
          );
          expect(dep.satisfiedSha).toBeUndefined();
        }
        const run = h.store.getCrewRun(tenant, h.older);
        const dependencies = h.store.listCrossCrewDependencies(tenant, 'scope');
        h.clock.advanceMs(60_000);
        await f.reconcile();
        await f.internal.delivery.advanceDelivery(f.authorize, 'terminal-replay', 'reconcile');
        expect(f.read()).toEqual(current);
        expect(h.store.getCrewRun(tenant, h.older)).toEqual(run);
        expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual(dependencies);
        expect(f.getPullRequestStatus).toHaveBeenCalledTimes(recorded ? 0 : 1);
        h.store.transaction(() => f.internal.leases.observeLeases(f.read()));
        expect(f.read().coordination!.quarantines).toContainEqual(
          expect.objectContaining({
            assignmentId: f.qa.assignmentId,
            workspaceId: f.qa.workspaceId,
            reason: 'integration_changed',
          }),
        );
      },
    );
  },
);
