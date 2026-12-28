import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CrossCrewDependency, CrossCrewGitMode } from '../../src/domain/cross-crew';
import type { SharedCredential, SharedGitHubExtendedApi } from '../../src/domain/shared';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import type { SharedDelivery } from '../../src/services/shared/shared-delivery';
import { installPactQuestionProjection, pactHarness } from '../helpers/cross-crew-pact-059';
import { tenant, tokens } from '../helpers/shared-026';

interface DeliveryFacade {
  delivery: SharedDelivery;
  crossCrewRunSources(scopeId: string): Array<{ runId: string }>;
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: 'reconcile',
  ): void;
}

describe('delivery PR terminal reconciliation', () => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });

  async function setup(gitMode: CrossCrewGitMode, autoMergePullRequests = false) {
    h = await pactHarness();
    const now = h.clock.now().toISOString();
    const upstream = h.store.getSharedRun(tenant, h.older)!;
    upstream.stage = 'delivered';
    upstream.deliveryPr = {
      runId: h.older,
      prNumber: 42,
      prUrl: 'https://github.com/owner/repo/pull/42',
      headBranch: `postbox/run-${h.older}`,
      headSha: 'a'.repeat(40),
      baseBranch: 'main',
      updatedAt: now,
    };
    h.store.putSharedRun(upstream);
    h.store.updateCrewRun({ ...h.store.getCrewRun(tenant, h.older)!, state: 'done' });
    const dependency: CrossCrewDependency = {
      depId: 'delivery-waiter',
      tenantId: tenant,
      scopeId: 'scope',
      dependentRunId: h.newer,
      upstreamRunId: h.older,
      gitMode,
      state: 'waiting',
      createdAt: now,
      updatedAt: now,
    };
    h.store.putCrossCrewDependency(dependency);
    const getPullRequestStatus = vi.fn<
      NonNullable<SharedGitHubExtendedApi['getPullRequestStatus']>
    >(async () => ({
      number: 42,
      url: upstream.deliveryPr!.prUrl,
      headBranch: upstream.deliveryPr!.headBranch,
      headSha: upstream.deliveryPr!.headSha,
      baseBranch: 'main',
      state: 'closed',
      merged: false,
    }));
    const mergePullRequestIfReady = vi.fn<
      NonNullable<SharedGitHubExtendedApi['mergePullRequestIfReady']>
    >(async () => ({ merged: false, reason: 'checks_failed' }));
    const rerunFailedCheckRuns =
      vi.fn<NonNullable<SharedGitHubExtendedApi['rerunFailedCheckRuns']>>();
    h.config.autoMergePullRequests = autoMergePullRequests;
    Object.assign(h.config.github!, {
      getPullRequestStatus,
      mergePullRequestIfReady,
      rerunFailedCheckRuns,
    });
    h.restart();
    const internal = h.service as unknown as DeliveryFacade;
    const credential = h.config.credentials.find((entry) => entry.id === 'operator')!;
    h.store.transaction(() => {
      const context = internal.boundRun(credential, h.newer);
      internal.refreshReady(credential, context, 'prepare-delivery-waiter', 'reconcile');
      h.store.putSharedRun(context.metadata);
    });
    expect(h.store.getSharedRun(tenant, h.newer)!.waitReason).toBe('waiting_on_peer_run');
    expect(h.store.listTasks(h.newer).every((task) => task.state === 'blocked')).toBe(true);
    const readPr = () => h.store.getSharedRun(tenant, h.older)!.deliveryPr!;
    const readDependency = () => h.store.getCrossCrewDependency(tenant, 'scope', dependency.depId)!;
    const reconcile = () =>
      internal.delivery.reconcileDeliveryPullRequest(
        () => ({ ...internal.boundRun(credential, h.older), credential }),
        'delivery-terminal',
      );
    h.clock.advanceMs(1000);
    return {
      readPr,
      readDependency,
      reconcile,
      getPullRequestStatus,
      mergePullRequestIfReady,
      rerunFailedCheckRuns,
    };
  }

  describe.each([false, true])('auto-merge enabled: %s', (autoMergePullRequests) => {
    it.each(['wait_only', 'rebase_onto_peer'] as const)(
      'persists closure and resolves %s downstream dependencies once',
      async (gitMode) => {
        const f = await setup(gitMode, autoMergePullRequests);
        const now = h.clock.now().toISOString();
        await f.reconcile();

        expect(f.readPr()).toMatchObject({ closedAt: now, updatedAt: now });
        expect(f.readPr().mergedAt).toBeUndefined();
        expect(f.readPr().mergeCommitSha).toBeUndefined();
        expect(f.readDependency()).toMatchObject({
          state: gitMode === 'wait_only' ? 'cancelled' : 'upstream_failed',
          updatedAt: now,
        });
        expect(f.readDependency().satisfiedBranch).toBeUndefined();
        expect(f.readDependency().satisfiedSha).toBeUndefined();
        const dependent = h.store.getSharedRun(tenant, h.newer)!;
        expect(dependent.waitReason).toBe(
          gitMode === 'wait_only' ? 'none' : 'waiting_on_operator_triage',
        );
        expect(h.store.getTask(tenant, h.taskId(h.newer))!.state).toBe(
          gitMode === 'wait_only' ? 'ready' : 'blocked',
        );
        expect(
          dependent.coordination!.invitations.some(
            (invitation) => invitation.kind === 'work' && invitation.state === 'active',
          ),
        ).toBe(gitMode === 'wait_only');
        expect(f.getPullRequestStatus).toHaveBeenCalledOnce();
        expect(f.mergePullRequestIfReady).toHaveBeenCalledTimes(autoMergePullRequests ? 1 : 0);
        expect(f.rerunFailedCheckRuns).not.toHaveBeenCalled();

        const before = {
          upstream: h.store.getSharedRun(tenant, h.older),
          dependent,
          dependency: f.readDependency(),
          tasks: h.store.listTasks(h.newer),
        };
        h.clock.advanceMs(60_000);
        await f.reconcile();
        expect({
          upstream: h.store.getSharedRun(tenant, h.older),
          dependent: h.store.getSharedRun(tenant, h.newer),
          dependency: f.readDependency(),
          tasks: h.store.listTasks(h.newer),
        }).toEqual(before);
        expect(f.getPullRequestStatus).toHaveBeenCalledOnce();
        expect(f.mergePullRequestIfReady).toHaveBeenCalledTimes(autoMergePullRequests ? 1 : 0);
      },
    );
  });

  it.each(['wait_only', 'rebase_onto_peer'] as const)(
    'preserves merged PR satisfaction and base coordinates for %s',
    async (gitMode) => {
      const f = await setup(gitMode);
      f.getPullRequestStatus.mockResolvedValue({
        number: 42,
        url: f.readPr().prUrl,
        headBranch: f.readPr().headBranch,
        headSha: f.readPr().headSha,
        baseBranch: 'main',
        state: 'closed',
        merged: true,
        mergeCommitSha: 'b'.repeat(40),
      });
      const now = h.clock.now().toISOString();
      await f.reconcile();

      expect(f.readPr()).toMatchObject({
        mergedAt: now,
        mergeCommitSha: 'b'.repeat(40),
        updatedAt: now,
      });
      expect(f.readPr().closedAt).toBeUndefined();
      expect(f.readDependency()).toMatchObject({
        state: 'satisfied',
        satisfiedBranch: 'main',
        satisfiedSha: 'b'.repeat(40),
        updatedAt: now,
      });
      expect(h.store.getSharedRun(tenant, h.newer)!.waitReason).toBe('none');
      expect(h.store.getTask(tenant, h.taskId(h.newer))!.state).toBe('ready');
      h.clock.advanceMs(60_000);
      await f.reconcile();
      expect(f.getPullRequestStatus).toHaveBeenCalledOnce();
      expect(f.readPr().updatedAt).toBe(now);
      expect(f.readDependency().updatedAt).toBe(now);
    },
  );

  it.each(['mergedAt', 'closedAt'] as const)(
    'does not poll or attempt to merge a PR with persisted %s',
    async (field) => {
      const f = await setup('wait_only', true);
      const upstream = h.store.getSharedRun(tenant, h.older)!;
      upstream.deliveryPr![field] = h.clock.now().toISOString();
      h.store.putSharedRun(upstream);
      await f.reconcile();
      expect(f.getPullRequestStatus).not.toHaveBeenCalled();
      expect(f.mergePullRequestIfReady).not.toHaveBeenCalled();
      expect(h.store.getSharedRun(tenant, h.older)).toEqual(upstream);
    },
  );

  it.each(['wait_only', 'rebase_onto_peer'] as const)(
    'recovers a closed upstream for a done dependent with %s without reopening work',
    async (gitMode) => {
      const f = await setup(gitMode, true);
      const dependent = h.store.getSharedRun(tenant, h.newer)!;
      dependent.stage = 'delivered';
      dependent.deliveryPr = { ...f.readPr(), runId: h.newer, prNumber: 43 };
      h.store.putSharedRun(dependent);
      h.store.updateCrewRun({ ...h.store.getCrewRun(tenant, h.newer)!, state: 'done' });
      for (const task of h.store.listTasks(h.newer))
        h.store.updateTask({ ...task, state: 'completed' });
      const tasks = h.store.listTasks(h.newer);
      const upstream = h.store.getSharedRun(tenant, h.older)!;
      upstream.deliveryPr!.closedAt = upstream.deliveryPr!.updatedAt;
      h.store.putSharedRun(upstream);
      await f.reconcile();
      expect(f.getPullRequestStatus).not.toHaveBeenCalled();
      expect(f.mergePullRequestIfReady).not.toHaveBeenCalled();
      expect(f.readDependency().state).toBe('waiting');

      const internal = h.service as unknown as DeliveryFacade;
      const credential = h.config.credentials.find((entry) => entry.id === 'operator')!;
      const refresh = () =>
        h.store.transaction(() => {
          const context = internal.boundRun(credential, h.newer);
          internal.refreshReady(credential, context, 'recover-done-delivery', 'reconcile');
          h.store.putSharedRun(context.metadata);
        });
      const now = h.clock.now().toISOString();
      refresh();
      expect(f.readDependency()).toMatchObject({
        state: gitMode === 'wait_only' ? 'cancelled' : 'upstream_failed',
        updatedAt: now,
      });
      h.clock.advanceMs(1000);
      refresh();
      expect(f.readDependency().updatedAt).toBe(now);
      expect(h.store.getCrewRun(tenant, h.newer)!.state).toBe('done');
      expect(h.store.listTasks(h.newer)).toEqual(tasks);
      expect(h.store.getSharedRun(tenant, h.newer)!.coordination!.invitations).toEqual(
        dependent.coordination!.invitations,
      );
      expect(h.store.getSharedRun(tenant, h.newer)!.stage).toBe('delivered');

      f.mergePullRequestIfReady.mockResolvedValue({ merged: true, sha: 'd'.repeat(40) });
      f.getPullRequestStatus.mockResolvedValue({
        number: 43,
        url: dependent.deliveryPr.prUrl,
        headBranch: dependent.deliveryPr.headBranch,
        headSha: dependent.deliveryPr.headSha,
        baseBranch: 'main',
        state: 'open',
        merged: false,
      });
      await internal.delivery.reconcileDeliveryPullRequest(
        () => ({ ...internal.boundRun(credential, h.newer), credential }),
        'recovered-delivery',
      );
      expect(f.mergePullRequestIfReady).toHaveBeenCalledTimes(gitMode === 'wait_only' ? 1 : 0);
      const pr = h.store.getSharedRun(tenant, h.newer)!.deliveryPr!;
      if (gitMode === 'wait_only')
        expect(pr).toMatchObject({
          mergedAt: h.clock.now().toISOString(),
          mergeCommitSha: 'd'.repeat(40),
        });
      else expect(pr).toEqual(dependent.deliveryPr);
      expect(h.store.getSharedRun(tenant, h.older)).toEqual(upstream);
    },
  );

  it.each(
    (['wait_only', 'rebase_onto_peer'] as const).flatMap((gitMode) =>
      (['none', 'mergedAt', 'closedAt'] as const).map((dependentPr) => ({ gitMode, dependentPr })),
    ),
  )(
    'scheduled reconciliation recovers persisted $gitMode waits for a settled dependent with $dependentPr PR',
    async ({ gitMode, dependentPr }) => {
      const f = await setup(gitMode);
      const root = await mkdtemp(join(tmpdir(), 'closed-pr-recovery-'));
      try {
        const credentialFile = join(root, 'automation.token');
        await writeFile(credentialFile, tokens.operator, { mode: 0o600 });
        h.config.automationCredentialFile = credentialFile;
        h.config.credentials.find((entry) => entry.id === 'operator')!.permissions = ['reconcile'];
        installPactQuestionProjection(h.config);
        const closedAt = h.clock.now().toISOString();
        for (const runId of [h.older, h.newer]) {
          const metadata = h.store.getSharedRun(tenant, runId)!;
          metadata.stage = 'delivered';
          metadata.projectionState = 'confirmed';
          metadata.projection!.intents = [];
          metadata.projection!.tasks = {};
          if (runId === h.older) metadata.deliveryPr!.closedAt = closedAt;
          else if (dependentPr !== 'none')
            metadata.deliveryPr = {
              ...f.readPr(),
              runId,
              prNumber: 43,
              closedAt: undefined,
              [dependentPr]: closedAt,
            };
          h.store.putSharedRun(metadata);
          h.store.updateCrewRun({ ...h.store.getCrewRun(tenant, runId)!, state: 'done' });
          for (const task of h.store.listTasks(runId))
            h.store.updateTask({ ...task, state: 'completed' });
        }
        h.clock.advanceMs(25 * 60 * 60 * 1000);
        h.restart();
        const internal = h.service as unknown as DeliveryFacade;
        const retainedRunIds = () =>
          internal
            .crossCrewRunSources('scope')
            .map((source) => source.runId)
            .sort();
        expect(retainedRunIds()).toEqual([h.older, h.newer].sort());
        const dependent = h.store.getSharedRun(tenant, h.newer)!;
        const tasks = h.store.listTasks(h.newer);
        const putDependency = vi.spyOn(h.store, 'putCrossCrewDependency');
        const now = h.clock.now().toISOString();

        vi.useFakeTimers();
        h.service.webhooks.start();
        await h.service.webhooks.runOnce();

        expect(f.readDependency()).toMatchObject({
          state: gitMode === 'wait_only' ? 'cancelled' : 'upstream_failed',
          updatedAt: now,
        });
        expect(retainedRunIds()).toEqual([]);
        const recovered = f.readDependency();
        h.clock.advanceMs(1000);
        await h.service.webhooks.runOnce();
        expect(f.readDependency()).toEqual(recovered);
        expect(putDependency).toHaveBeenCalledOnce();
        expect(h.store.getCrewRun(tenant, h.newer)!.state).toBe('done');
        expect(h.store.listTasks(h.newer)).toEqual(tasks);
        expect(h.store.getSharedRun(tenant, h.newer)!.coordination!.invitations).toEqual(
          dependent.coordination!.invitations,
        );
        expect(f.getPullRequestStatus).not.toHaveBeenCalled();
        expect(f.mergePullRequestIfReady).not.toHaveBeenCalled();
      } finally {
        await h.service.webhooks.stop();
        vi.useRealTimers();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(['headSha', 'prNumber', 'mergedAt', 'closedAt'] as const)(
    'does not apply a stale closure after %s changes during the status poll',
    async (field) => {
      const f = await setup('wait_only');
      const originalPr = f.readPr();
      const originalDependency = f.readDependency();
      f.getPullRequestStatus.mockImplementationOnce(async () => {
        const upstream = h.store.getSharedRun(tenant, h.older)!;
        if (field === 'headSha') upstream.deliveryPr!.headSha = 'c'.repeat(40);
        else if (field === 'prNumber') upstream.deliveryPr!.prNumber = 43;
        else upstream.deliveryPr![field] = h.clock.now().toISOString();
        h.store.putSharedRun(upstream);
        return {
          number: originalPr.prNumber,
          url: originalPr.prUrl,
          headBranch: originalPr.headBranch,
          headSha: originalPr.headSha,
          baseBranch: originalPr.baseBranch,
          state: 'closed',
          merged: false,
        };
      });

      await f.reconcile();

      expect(f.readPr()).toEqual({
        ...originalPr,
        [field]:
          field === 'headSha'
            ? 'c'.repeat(40)
            : field === 'prNumber'
              ? 43
              : h.clock.now().toISOString(),
      });
      expect(f.readDependency()).toEqual(originalDependency);
      expect(h.store.getSharedRun(tenant, h.newer)!.waitReason).toBe('waiting_on_peer_run');
    },
  );
});
