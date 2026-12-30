import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrossCrewDependency, CrossCrewPact } from '../../src/domain/cross-crew';
import type {
  SharedBulletinBatchIdentity,
  SharedCredential,
  SharedInvitationRecord,
} from '../../src/domain/shared';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import type { SharedDelivery } from '../../src/services/shared/shared-delivery';
import type { SharedInvitations } from '../../src/services/shared/shared-invitations';
import type { SharedPlacement } from '../../src/services/shared/shared-placement';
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

type Assignment = {
  assignmentId: string;
  token: string;
  processInstanceId: string;
};

describe.each(['memory', 'sqlite'] as const)('%s downstream pact sequencing', (kind) => {
  let h: Awaited<ReturnType<typeof pactHarness>>;
  let reviewer: SharedCredential;
  let reviewSession: { sessionId: string; generation: number };
  let request = 0;
  beforeEach(async () => {
    h = await pactHarness(kind);
    for (const [runId, integrationSha] of [
      [h.older, 'b'.repeat(40)],
      [h.newer, 'a'.repeat(40)],
    ] as const)
      h.store.upsertRunGitState({
        tenantId: tenant,
        crewRunId: runId,
        baseBranch: 'main',
        baseSha: 'a'.repeat(40),
        integrationBranch: `postbox/run-${runId}`,
        integrationSha,
        updatedAt: h.clock.now().toISOString(),
      });
    h.config.artifactOrigins = ['https://artifacts.invalid'];
    reviewer = {
      ...h.config.credentials.find((credential) => credential.id === 'contributor')!,
      id: 'other',
      tokenHash: hash(tokens.other),
      userId: 'independent-reviewer',
      poolId: 'pool-b',
      roles: ['reviewer', 'qa'],
      permissions: ['contribute'],
      workspaces: [{ id: 'reviewer', repositoryId: '20', isolation: 'isolated' }],
    };
    h.config.credentials.push(reviewer);
    await h.service.execute('grant_put', tokens.other, {
      ...grantInput('reviewer-grant'),
      poolId: 'pool-b',
      roles: reviewer.roles,
      workspaces: reviewer.workspaces,
    });
    const registered = (await h.service.execute('host_register', tokens.other, {
      ...registerInput('reviewer-register'),
      hostId: 'reviewer-host',
      agentId: 'reviewer-agent',
      bootId: 'reviewer-boot',
      roles: reviewer.roles,
      workspaceIds: ['reviewer'],
    })) as typeof reviewSession;
    reviewSession = { sessionId: registered.sessionId, generation: registered.generation };
    await h.service.execute('scope_put', tokens.operator, {
      ...scopeInput('downstream-short-timeout'),
      expectedRevision: 1,
      pactTimeoutSeconds: 1,
    });
  });
  afterEach(async () => h?.close());

  const metadata = (runId: string) => h.store.getSharedRun(tenant, runId)!;
  function confirmPeerPreparation() {
    const dependency = h.store
      .listCrossCrewDependencies(tenant, 'scope')
      .find((row) => row.dependentRunId === h.newer && row.state === 'satisfied')!;
    expect(dependency.satisfiedSha).toBe('b'.repeat(40));
    const pin = h.store.getRunGitState(tenant, h.newer)!;
    h.store.upsertRunGitState({
      ...pin,
      integrationSha: 'c'.repeat(40),
      peerPreparations: [
        {
          depId: dependency.depId,
          satisfiedSha: dependency.satisfiedSha!,
          expectedIntegrationSha: pin.integrationSha,
          state: 'confirmed',
          integratedSha: 'c'.repeat(40),
          updatedAt: h.clock.now().toISOString(),
        },
      ],
    });
  }
  function refresh(runId: string) {
    const internal = h.service as unknown as {
      boundRun(credential: SharedCredential, runId: string): SharedRunContext;
      refreshReady(
        credential: SharedCredential,
        context: SharedRunContext,
        correlationId: string,
        operation: 'reconcile',
      ): void;
    };
    const credential = h.config.credentials.find((entry) => entry.id === 'operator')!;
    h.store.transaction(() => {
      const context = internal.boundRun(credential, runId);
      internal.refreshReady(credential, context, 'prepared-peer', 'reconcile');
      h.store.putSharedRun(context.metadata);
    });
  }
  const invite = (runId: string, key: string, kind: 'work' | 'review' = 'work') =>
    metadata(runId).coordination!.invitations.find(
      (row) => row.kind === kind && row.taskId === h.taskId(runId, key) && row.state === 'active',
    );
  async function claim(runId: string, key: string) {
    const invitation = invite(runId, key)!;
    expect(invitation).toBeDefined();
    return (await h.service.execute('claim', tokens.contributor, {
      ...envelope(`work-claim-${++request}`),
      ...h.session,
      runId,
      kind: 'work',
      taskId: h.taskId(runId, key),
      expectedAttempt: 0,
      invitationMessageId: invitation.messageId,
      processInstanceId: `work-process-${request}`,
    })) as Assignment;
  }
  async function finish(runId: string, key: string, worker?: Assignment) {
    worker ??= await claim(runId, key);
    const taskId = h.taskId(runId, key);
    const sourceDigest = hash(`source-${taskId}`);
    const evidenceDigest = hash(`evidence-${taskId}`);
    await h.service.execute('outcome', tokens.contributor, {
      ...envelope(`outcome-${++request}`),
      ...h.session,
      assignmentId: worker.assignmentId,
      token: worker.token,
      processInstanceId: worker.processInstanceId,
      runId,
      taskId,
      attempt: 0,
      outcome: 'completed',
      sourceDigest,
      evidenceDigest,
      checks: [{ name: 'test', status: 'pass', evidenceDigest }],
      artifacts: [
        {
          uri: `https://artifacts.invalid/${taskId}/source`,
          digest: sourceDigest,
          kind: 'source',
          shareWithTaskIds: h.store.listTasks(runId).map((task) => task.id),
        },
        {
          uri: `https://artifacts.invalid/${taskId}/evidence`,
          digest: evidenceDigest,
          kind: 'evidence',
          shareWithTaskIds: h.store.listTasks(runId).map((task) => task.id),
        },
      ],
    });
    const invitation = invite(runId, key, 'review')!;
    expect(invitation).toBeDefined();
    const review = (await h.service.execute('claim', tokens.other, {
      ...envelope(`review-claim-${++request}`),
      ...reviewSession,
      runId,
      kind: 'review',
      taskId,
      expectedAttempt: 0,
      expectedSourceDigest: sourceDigest,
      invitationMessageId: invitation.messageId,
      processInstanceId: `review-process-${request}`,
    })) as Assignment;
    await h.service.execute('review', tokens.other, {
      ...envelope(`review-${++request}`),
      ...reviewSession,
      assignmentId: review.assignmentId,
      token: review.token,
      processInstanceId: review.processInstanceId,
      runId,
      taskId,
      attempt: 0,
      sourceDigest,
      evidenceDigest,
      decision: 'SHIP',
      feedback: 'Independently verified the source and required test evidence.',
    });
  }
  async function propose() {
    const planner = h.olderAssignment;
    return (await h.service.execute('pact_propose', tokens.contributor, {
      ...envelope('older-proposal'),
      ...h.session,
      runId: h.older,
      assignmentId: planner.assignmentId,
      token: planner.token,
      processInstanceId: planner.processInstanceId,
      expectedRevision: h.store.getCrewRevision(tenant, h.older),
      targetRunId: h.newer,
      proposal: {
        kind: 'shared_contract',
        terms: { reason: 'One shared billing contract', contracts: ['API.v2'] },
      },
    })) as CrossCrewPact;
  }

  it.each(['ready', 'claimed'] as const)(
    'keeps %s downstream integration behind fallback without discarding accepted work',
    async (integrationState) => {
      const pact = await propose();
      await finish(h.newer, 'schema');
      await finish(h.newer, 'independent');
      const integrationInvitation = invite(h.newer, 'integration')!;
      expect(integrationInvitation).toBeDefined();
      const integrationWorker =
        integrationState === 'claimed' ? await claim(h.newer, 'integration') : undefined;
      const schemaBefore = h.store.getTask(tenant, h.taskId(h.newer));
      const outcomesBefore = metadata(h.newer).coordination!.outcomes;
      h.clock.advanceMs(1000);
      await h.service.webhooks.runOnce();
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toMatchObject({
        state: 'accepted',
        kind: 'sequence',
      });
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([
        expect.objectContaining({
          dependentRunId: h.newer,
          dependentTaskId: h.taskId(h.newer),
          upstreamRunId: h.older,
          state: 'waiting',
        }),
      ]);
      expect(h.store.getTask(tenant, h.taskId(h.newer))).toEqual(schemaBefore);
      expect(metadata(h.newer).coordination!.outcomes).toEqual(outcomesBefore);
      if (integrationWorker) {
        await finish(h.newer, 'integration', integrationWorker);
        expect(h.store.getTask(tenant, h.taskId(h.newer, 'integration'))!.state).toBe('completed');
        expect(h.store.getCrewRun(tenant, h.newer)!.state).not.toBe('done');
      } else {
        expect(h.store.getTask(tenant, h.taskId(h.newer, 'integration'))!.state).toBe('blocked');
        expect(invite(h.newer, 'integration')).toBeUndefined();
        expect(
          metadata(h.newer).coordination!.invitations.find(
            (row) => row.messageId === integrationInvitation.messageId,
          )!.state,
        ).toBe('retired');
      }
      expect(metadata(h.newer).waitReason).toBe('waiting_on_peer_run');
      await finish(h.older, 'schema');
      await finish(h.older, 'independent');
      await finish(h.older, 'integration');
      expect(h.store.getCrewRun(tenant, h.older)!.state).toBe('done');
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')[0]!.state).toBe('satisfied');
      if (!integrationWorker) {
        expect(invite(h.newer, 'integration')).toBeDefined();
        await expect(claim(h.newer, 'integration')).rejects.toMatchObject({
          code: 'DEPENDENCY_BLOCKED',
        });
      }
      expect(h.store.getCrewRun(tenant, h.newer)!.state).not.toBe('done');
      confirmPeerPreparation();
      refresh(h.newer);
      if (!integrationWorker) {
        await finish(h.newer, 'integration');
      }
      expect(h.store.getCrewRun(tenant, h.newer)!.state).toBe('done');
      expect(metadata(h.newer).waitReason).toBe('none');
      expect(h.store.getTask(tenant, h.taskId(h.newer))).toEqual(schemaBefore);
      expect(metadata(h.newer).coordination!.outcomes.slice(0, 2)).toEqual(outcomesBefore);
    },
  );

  it.each(['wait_only', 'rebase_onto_peer'] as const)(
    'gates QA on %s readiness while ordinary work remains unfinished',
    (gitMode) => {
      const record = metadata(h.newer);
      record.qaState = 'in_qa';
      record.qaAttempt = 0;
      record.reviewedIntegrationSha = 'a'.repeat(40);
      const invitation: SharedInvitationRecord = {
        messageId: 'qa-invitation',
        mailboxActorId: 'qa-mailbox',
        kind: 'qa',
        state: 'active',
        eligibilityGeneration: 0,
        attempt: 0,
        reviewedIntegrationSha: record.reviewedIntegrationSha,
      };
      const placement = (h.service as unknown as { placement: SharedPlacement }).placement;
      const eligible = () =>
        placement.eligible(
          reviewer,
          h.store.getSharedSession(tenant, reviewSession.sessionId)!,
          h.store.getSharedScope(tenant, 'scope')!,
          record,
          invitation,
        );
      expect(h.store.listTasks(h.newer).some((task) => task.state !== 'completed')).toBe(true);
      expect(eligible()).toBe(true);
      const dependency: CrossCrewDependency = {
        tenantId: tenant,
        scopeId: 'scope',
        depId: 'qa-sequence',
        dependentRunId: h.newer,
        dependentTaskId: h.taskId(h.newer),
        upstreamRunId: h.older,
        gitMode,
        state: 'waiting',
        satisfiedSha: 'b'.repeat(40),
        createdAt: h.clock.now().toISOString(),
        updatedAt: h.clock.now().toISOString(),
      };
      for (const state of ['waiting', 'upstream_failed', 'satisfied', 'cancelled'] as const) {
        h.store.putCrossCrewDependency({ ...dependency, state });
        expect(eligible(), state).toBe(
          state === 'cancelled' || (state === 'satisfied' && gitMode === 'wait_only'),
        );
      }
      h.store.putCrossCrewDependency({ ...dependency, state: 'satisfied' });
      if (gitMode === 'rebase_onto_peer') {
        confirmPeerPreparation();
        expect(eligible()).toBe(false);
        record.reviewedIntegrationSha = h.store.getRunGitState(tenant, h.newer)!.integrationSha;
        expect(eligible()).toBe(false);
        invitation.reviewedIntegrationSha = record.reviewedIntegrationSha;
      }
      expect(eligible()).toBe(true);
    },
  );

  it.each(['before merge', 'during merge authorization', 'after claimed integration'] as const)(
    'prepares delivery through coordination when fallback attaches a dependency %s',
    async (timing) => {
      const directory = await mkdtemp(join(tmpdir(), 'postbox-fallback-preparation-'));
      try {
        const remote = join(directory, 'remote.git');
        const git = (...args: string[]) =>
          execFileSync(
            'git',
            [
              '-c',
              'user.name=Postbox test',
              '-c',
              'user.email=test@example.test',
              '-c',
              'commit.gpgSign=false',
              ...args,
            ],
            { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ).trim();
        git('init', '--bare', '-b', 'main', remote);
        git('init', '-b', 'main');
        git('commit', '--allow-empty', '-m', 'base');
        const base = git('rev-parse', 'HEAD');
        await writeFile(join(directory, 'downstream.txt'), 'accepted downstream work');
        git('add', 'downstream.txt');
        git('commit', '-m', 'downstream');
        const previous = git('rev-parse', 'HEAD');
        git('checkout', '--detach', base);
        await writeFile(join(directory, 'peer.txt'), 'late peer work');
        git('add', 'peer.txt');
        git('commit', '-m', 'peer');
        const peer = git('rev-parse', 'HEAD');
        const branch = `postbox/run-${h.newer}`;
        git('push', remote, `${previous}:refs/heads/${branch}`);
        for (const [runId, integrationSha] of [
          [h.older, peer],
          [h.newer, previous],
        ] as const)
          h.store.upsertRunGitState({
            tenantId: tenant,
            crewRunId: runId,
            baseBranch: 'main',
            baseSha: base,
            integrationBranch: `postbox/run-${runId}`,
            integrationSha,
            updatedAt: h.clock.now().toISOString(),
          });
        const pact = await propose();
        await finish(h.newer, 'schema');
        await finish(h.newer, 'independent');
        const claimedIntegration =
          timing === 'after claimed integration' ? await claim(h.newer, 'integration') : undefined;
        if (!claimedIntegration) await finish(h.newer, 'integration');
        expect(h.store.getCrewRun(tenant, h.newer)!.state).toBe(
          claimedIntegration ? 'executing' : 'done',
        );
        let tasks = h.store.listTasks(h.newer);
        let outcomes = metadata(h.newer).coordination!.outcomes;
        const planningAssignment = metadata(h.newer).coordination!.assignments.find(
          (entry) => entry.kind === 'planning',
        )!;
        expect(planningAssignment.state).toBe(claimedIntegration ? 'active' : 'completed');
        const record = metadata(h.newer);
        if (!claimedIntegration)
          record.deliveryPr = {
            runId: h.newer,
            prNumber: 42,
            prUrl: 'https://github.com/owner/repo/pull/42',
            headBranch: branch,
            headSha: previous,
            baseBranch: 'main',
            updatedAt: h.clock.now().toISOString(),
          };
        record.qaStage = 'off';
        h.store.putSharedRun(record);
        const finishUpstream = async () => {
          await finish(h.older, 'schema');
          await finish(h.older, 'independent');
          await finish(h.older, 'integration');
        };
        const expirePact = async () => {
          h.clock.advanceMs(1000);
          await h.service.webhooks.runOnce();
        };
        const mergeWrite = vi.fn();
        const merge = vi.fn<
          NonNullable<NonNullable<typeof h.config.github>['mergePullRequestIfReady']>
        >(async (_scope, input, authorize) => {
          if (timing === 'during merge authorization') await expirePact();
          authorize?.();
          mergeWrite(input.expectedHeadSha);
          return { merged: true, sha: input.expectedHeadSha };
        });
        h.config.autoMergePullRequests = true;
        h.config.github!.mergePullRequestIfReady = merge;
        h.restart();
        const authorize = () => {
          const current = metadata(h.newer);
          return {
            metadata: current,
            coordination: current.coordination!,
            scope: h.store.getSharedScope(tenant, 'scope')!,
            run: h.store.getCrewRun(tenant, h.newer)!,
            credential: h.config.credentials.find((entry) => entry.id === 'operator')!,
          };
        };
        const delivery = () => (h.service as unknown as { delivery: SharedDelivery }).delivery;
        const reconcile = () =>
          delivery().reconcileDeliveryPullRequest(authorize, 'delivery-fallback');
        if (timing !== 'during merge authorization') {
          await expirePact();
          if (claimedIntegration) await finish(h.newer, 'integration', claimedIntegration);
          await reconcile();
          expect(merge).not.toHaveBeenCalled();
        } else {
          await expect(reconcile()).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
        }
        expect(mergeWrite).not.toHaveBeenCalled();
        expect(metadata(h.newer).deliveryPr?.mergedAt).toBeUndefined();
        if (claimedIntegration) {
          expect(metadata(h.newer).deliveryPr).toBeUndefined();
          expect(h.store.listTasks(h.newer).every((task) => task.state === 'completed')).toBe(true);
        }
        expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toMatchObject({
          state: 'accepted',
          kind: 'sequence',
        });
        expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([
          expect.objectContaining({ dependentRunId: h.newer, state: 'waiting' }),
        ]);
        if (claimedIntegration) {
          tasks = h.store.listTasks(h.newer);
          outcomes = metadata(h.newer).coordination!.outcomes;
        }
        await finishUpstream();
        const dependency = h.store.listCrossCrewDependencies(tenant, 'scope')[0]!;
        expect(dependency).toMatchObject({ state: 'satisfied', satisfiedSha: peer });
        await reconcile();
        expect(mergeWrite).not.toHaveBeenCalled();

        // The persisted dependency must drive a fresh planner turn after restart.
        h.restart();
        const inbox = () =>
          h.service.execute('inbox', tokens.contributor, {
            contractVersion: '1.0',
            correlationId: envelope('late-peer-preparation-inbox').correlationId,
            ...h.session,
            scopeId: 'scope',
            role: 'planner',
            waitMs: 0,
            limit: 100,
          });
        const invitations = (await inbox()) as {
          deliveries: Array<{
            runId: string;
            messageId: string;
            kind: string;
            coordinationKind?: string;
            bulletinBatch?: SharedBulletinBatchIdentity;
          }>;
        };
        let invitation = invitations.deliveries.find(
          (entry) =>
            entry.runId === h.newer &&
            entry.kind === 'coordination_request' &&
            entry.coordinationKind === 'bulletin',
        );
        expect(invitation).toBeDefined();
        const pending = metadata(h.newer).pendingBulletins;
        if (!claimedIntegration)
          expect(pending).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                sourceRunId: h.older,
                targetRunId: h.newer,
                summary: expect.stringContaining(dependency.depId),
              }),
            ]),
          );
        await inbox();
        expect(metadata(h.newer).pendingBulletins).toEqual(pending);
        if (claimedIntegration) {
          const ordinaryMilestones = (await h.service.execute('claim', tokens.contributor, {
            ...envelope('pre-pr-milestones-claim'),
            ...h.session,
            runId: h.newer,
            kind: 'coordination',
            coordinationKind: 'bulletin',
            bulletinBatch: invitation!.bulletinBatch,
            invitationMessageId: invitation!.messageId,
            processInstanceId: 'pre-pr-milestones',
          })) as Assignment & { bulletinBatch: SharedBulletinBatchIdentity };
          await h.service.execute('coordination_complete', tokens.contributor, {
            ...envelope('pre-pr-milestones-complete'),
            ...h.session,
            runId: h.newer,
            assignmentId: ordinaryMilestones.assignmentId,
            token: ordinaryMilestones.token,
            processInstanceId: ordinaryMilestones.processInstanceId,
            bulletinBatch: ordinaryMilestones.bulletinBatch,
            coordinationKind: 'bulletin',
            action: 'no_action',
          });
          // No task or ordinary milestone invitation remains. A persisted peer
          // preparation must still schedule a planner before the first PR exists.
          h.restart();
          invitation = ((await inbox()) as typeof invitations).deliveries.find(
            (entry) =>
              entry.runId === h.newer &&
              entry.kind === 'coordination_request' &&
              entry.coordinationKind === 'bulletin',
          );
          expect(invitation).toBeDefined();
          expect(metadata(h.newer).pendingBulletins).toEqual([
            expect.objectContaining({
              bulletinId: expect.stringMatching(/^peer-preparation:/),
              summary: expect.stringContaining(dependency.depId),
            }),
          ]);
          expect(metadata(h.newer).deliveryPr).toBeUndefined();
        }
        const coordination = (await h.service.execute('claim', tokens.contributor, {
          ...envelope('late-peer-preparation-claim'),
          ...h.session,
          runId: h.newer,
          kind: 'coordination',
          coordinationKind: 'bulletin',
          bulletinBatch: invitation!.bulletinBatch,
          invitationMessageId: invitation!.messageId,
          processInstanceId: 'late-peer-preparation',
        })) as Assignment & { bulletinBatch: SharedBulletinBatchIdentity };
        expect(h.store.getCrewRun(tenant, h.newer)!.state).toBe('executing');
        expect(h.store.listTasks(h.newer)).toEqual(tasks);
        expect(metadata(h.newer).coordination!.outcomes).toEqual(outcomes);
        expect(
          metadata(h.newer).coordination!.assignments.find(
            (entry) => entry.assignmentId === planningAssignment.assignmentId,
          ),
        ).toEqual(planningAssignment);
        expect(
          metadata(h.newer).coordination!.invitations.filter(
            (entry) => entry.kind === 'work' && entry.state === 'active',
          ),
        ).toEqual([]);
        const pool = new PoolInvitesService({
          coordinatorUrl: 'https://coordinator.example',
          binaryBaseUrl: 'https://artifacts.example',
          shared: h.config,
          store: h.store,
          clock: h.clock,
          bus: h.bus,
          wakeup: h.services.wakeup,
          verifyGitHubIdentity: async () => null,
          publicationRemote: () => remote,
        });
        const session = { scopeId: 'scope', runId: h.newer, ...h.session };
        const preparation = {
          ...session,
          depId: dependency.depId,
          satisfiedSha: peer,
          expectedIntegrationSha: previous,
        };
        expect(
          await pool.gitState(tokens.contributor, { ...session, action: 'get' }),
        ).toMatchObject({
          preparationRequirements: [
            {
              depId: dependency.depId,
              satisfiedSha: peer,
              expectedIntegrationSha: previous,
              state: 'required',
            },
          ],
        });
        await pool.gitState(tokens.contributor, { ...preparation, action: 'prepare_peer' });
        await reconcile();
        expect(mergeWrite).not.toHaveBeenCalled();
        git('merge', '--no-ff', '--no-edit', previous);
        const confirmed = git('rev-parse', 'HEAD');
        const tree = git('rev-parse', 'HEAD^{tree}');
        git('push', remote, `${confirmed}:refs/heads/${branch}`);
        expect(
          await pool.gitState(tokens.contributor, {
            ...preparation,
            action: 'confirm_peer',
            integratedSha: confirmed,
          }),
        ).toMatchObject({
          preparationRequirements: [{ state: 'confirmed', integratedSha: confirmed }],
        });
        await h.service.execute('coordination_complete', tokens.contributor, {
          ...envelope('late-peer-preparation-complete'),
          ...h.session,
          runId: h.newer,
          assignmentId: coordination.assignmentId,
          token: coordination.token,
          processInstanceId: coordination.processInstanceId,
          bulletinBatch: coordination.bulletinBatch,
          coordinationKind: 'bulletin',
          action: 'no_action',
        });
        await reconcile();
        expect(mergeWrite).not.toHaveBeenCalled();

        // Confirmation moves delivery to the verified remote head; normal delivery
        // revalidation must complete before that head can merge.
        for (const task of tasks)
          h.store.upsertTaskAttemptGit({
            tenantId: tenant,
            crewRunId: h.newer,
            taskId: task.id,
            attempt: task.attempt,
            baseSha: base,
            reviewedSha: previous,
            integratedSha: previous,
            rescueRef: null,
            updatedAt: h.clock.now().toISOString(),
          });
        const remotePr = {
          number: 42,
          url: 'https://github.com/owner/repo/pull/42',
          headBranch: branch,
          headSha: confirmed,
          baseBranch: 'main',
        };
        h.config.github!.getIntegrationRevision = async () => ({
          headSha: confirmed,
          treeSha: tree,
        });
        h.config.github!.listPullRequests = async () => (claimedIntegration ? [] : [remotePr]);
        h.config.github!.upsertPullRequest = async (_scope, input, assertReady) => {
          assertReady?.();
          expect(input.headSha).toBe(confirmed);
          return remotePr;
        };
        h.restart();
        await delivery().advanceDelivery(authorize, 'prepared-peer-delivery', 'reconcile');
        await reconcile();
        expect(mergeWrite).toHaveBeenCalledOnce();
        expect(mergeWrite).toHaveBeenCalledWith(confirmed);
        expect(metadata(h.newer).deliveryPr).toMatchObject({
          headSha: confirmed,
          mergedAt: h.clock.now().toISOString(),
        });
        expect(h.store.listTasks(h.newer)).toEqual(tasks);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    {
      qaStage: 'off',
      concurrentPublication: false,
      existingPr: true,
      priorQa: 'passed',
      claimInitialQa: false,
    },
    {
      qaStage: 'required',
      concurrentPublication: false,
      existingPr: true,
      priorQa: 'passed',
      claimInitialQa: false,
    },
    {
      qaStage: 'required',
      concurrentPublication: true,
      existingPr: true,
      priorQa: 'passed',
      claimInitialQa: false,
    },
    {
      qaStage: 'required',
      concurrentPublication: false,
      existingPr: false,
      priorQa: 'in_qa',
      claimInitialQa: true,
    },
    {
      qaStage: 'required',
      concurrentPublication: false,
      existingPr: false,
      priorQa: 'in_qa',
      claimInitialQa: false,
    },
    {
      qaStage: 'required',
      concurrentPublication: false,
      existingPr: false,
      priorQa: 'passed',
      claimInitialQa: false,
    },
  ] as const)(
    'revalidates late peer QA $priorQa with stage $qaStage (existing PR: $existingPr, concurrent publication: $concurrentPublication, initially claimed: $claimInitialQa)',
    async ({ qaStage, concurrentPublication, existingPr, priorQa, claimInitialQa }) => {
      await finish(h.newer, 'schema');
      await finish(h.newer, 'independent');
      await finish(h.newer, 'integration');
      expect(h.store.getCrewRun(tenant, h.newer)!.state).toBe('done');
      const directory = await mkdtemp(join(tmpdir(), 'postbox-late-delivery-'));
      try {
        const remote = join(directory, 'remote.git');
        const git = (...args: string[]) =>
          execFileSync(
            'git',
            [
              '-c',
              'user.name=Postbox test',
              '-c',
              'user.email=test@example.test',
              '-c',
              'commit.gpgSign=false',
              ...args,
            ],
            { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
          ).trim();
        git('init', '--bare', '-b', 'main', remote);
        git('init', '-b', 'main');
        git('commit', '--allow-empty', '-m', 'base');
        const base = git('rev-parse', 'HEAD');
        await writeFile(join(directory, 'downstream.txt'), 'accepted downstream work');
        git('add', 'downstream.txt');
        git('commit', '-m', 'downstream');
        const previous = git('rev-parse', 'HEAD');
        const previousTree = git('rev-parse', 'HEAD^{tree}');
        git('checkout', '--detach', base);
        await writeFile(join(directory, 'peer.txt'), 'late peer work');
        git('add', 'peer.txt');
        git('commit', '-m', 'peer');
        const peer = git('rev-parse', 'HEAD');
        git('merge', '--no-ff', '--no-edit', previous);
        const confirmed = git('rev-parse', 'HEAD');
        let tree = git('rev-parse', 'HEAD^{tree}');
        const branch = `postbox/run-${h.newer}`;
        git('push', remote, `${confirmed}:refs/heads/${branch}`);
        h.store.upsertRunGitState({
          tenantId: tenant,
          crewRunId: h.newer,
          baseBranch: 'main',
          baseSha: base,
          integrationBranch: branch,
          integrationSha: previous,
          updatedAt: h.clock.now().toISOString(),
        });
        for (const task of h.store.listTasks(h.newer))
          h.store.upsertTaskAttemptGit({
            tenantId: tenant,
            crewRunId: h.newer,
            taskId: task.id,
            attempt: task.attempt,
            baseSha: base,
            reviewedSha: previous,
            integratedSha: previous,
            rescueRef: null,
            updatedAt: h.clock.now().toISOString(),
          });
        const record = metadata(h.newer);
        const remotePr = {
          number: 42,
          url: 'https://github.com/owner/repo/pull/42',
          headBranch: branch,
          headSha: confirmed,
          baseBranch: 'main',
        };
        if (existingPr)
          record.deliveryPr = {
            runId: h.newer,
            prNumber: remotePr.number,
            prUrl: remotePr.url,
            headBranch: branch,
            headSha: previous,
            baseBranch: 'main',
            updatedAt: h.clock.now().toISOString(),
          };
        record.qaStage = qaStage;
        record.qaState = priorQa === 'in_qa' ? 'idle' : 'passed';
        record.qaAttempt = 0;
        record.reviewedIntegrationSha = previous;
        record.reviewedIntegrationTreeSha = previousTree;
        record.qaReports = [
          {
            runId: h.newer,
            attempt: 0,
            reviewedIntegrationSha: previous,
            verdict: 'QA_PASS',
            criteriaChecks: [{ criterion: 'prior revision works', passed: true }],
            commandEvidence: [{ command: 'test', exitCode: 0, evidence: 'old revision passed' }],
            findings: [],
          },
        ];
        if (priorQa === 'in_qa') record.qaReports = [];
        record.projection ??= {
          parentIssueNumber: Number(record.parentIssueId),
          tasks: {},
          intents: [],
        };
        if (!existingPr) {
          record.stage = 'in_review';
          h.store.updateCrewRun({ ...h.store.getCrewRun(tenant, h.newer)!, state: 'executing' });
        }
        h.store.putSharedRun(record);
        const dependency: CrossCrewDependency = {
          depId: 'late-delivery-peer',
          tenantId: tenant,
          scopeId: 'scope',
          dependentRunId: h.newer,
          upstreamRunId: h.older,
          gitMode: 'rebase_onto_peer',
          state: 'satisfied',
          satisfiedSha: peer,
          createdAt: h.clock.now().toISOString(),
          updatedAt: h.clock.now().toISOString(),
        };
        let merged = false;
        let remotePrExists = existingPr;
        let observedHead = existingPr ? confirmed : previous;
        let observedTree = existingPr ? tree : previousTree;
        const mergeWrite = vi.fn();
        const merge = vi.fn<
          NonNullable<NonNullable<typeof h.config.github>['mergePullRequestIfReady']>
        >(async (_scope, input, authorize) => {
          authorize?.();
          // Match the GitHub adapter: stale expected heads are never mergeable.
          if (input.expectedHeadSha !== remotePr.headSha)
            return { merged: false, reason: 'not_mergeable' };
          mergeWrite(input.expectedHeadSha);
          merged = true;
          return { merged: true, sha: remotePr.headSha };
        });
        h.config.autoMergePullRequests = true;
        h.config.github!.mergePullRequestIfReady = merge;
        h.config.github!.getPullRequestStatus = async () => ({
          ...remotePr,
          state: 'open',
          merged,
        });
        h.config.github!.getIntegrationRevision = async () => ({
          headSha: observedHead,
          treeSha: observedTree,
        });
        h.config.github!.listPullRequests = async () => (remotePrExists ? [remotePr] : []);
        h.config.github!.upsertPullRequest = async (_scope, input, authorize) => {
          authorize?.();
          expect(input.number).toBe(remotePrExists ? 42 : undefined);
          expect(input.headSha).toBe(remotePr.headSha);
          remotePrExists = true;
          return remotePr;
        };
        h.restart();
        const delivery = (h.service as unknown as { delivery: SharedDelivery }).delivery;
        const authorize = () => {
          const current = metadata(h.newer);
          return {
            metadata: current,
            coordination: current.coordination!,
            scope: h.store.getSharedScope(tenant, 'scope')!,
            run: h.store.getCrewRun(tenant, h.newer)!,
            credential: h.config.credentials.find((entry) => entry.id === 'operator')!,
          };
        };
        let obsoleteQa: Assignment | undefined;
        let obsoleteInvitation: SharedInvitationRecord | undefined;
        if (priorQa === 'in_qa') {
          await delivery.advanceDelivery(authorize, 'initial-qa', 'reconcile');
          obsoleteInvitation = metadata(h.newer).coordination!.invitations.findLast(
            (entry) => entry.kind === 'qa' && entry.state === 'active',
          )!;
          if (claimInitialQa)
            obsoleteQa = (await h.service.execute('claim', tokens.other, {
              ...envelope('before-first-pr-qa-claim'),
              ...reviewSession,
              runId: h.newer,
              kind: 'qa',
              expectedAttempt: 0,
              expectedIntegrationSha: previous,
              invitationMessageId: obsoleteInvitation.messageId,
              processInstanceId: 'before-first-pr-qa-process',
            })) as Assignment;
        }
        expect(metadata(h.newer).qaState).toBe(priorQa);
        if (!existingPr) {
          expect(metadata(h.newer).deliveryPr).toBeUndefined();
          expect(metadata(h.newer).deliveryRevalidationSha).toBeUndefined();
        }
        h.store.putCrossCrewDependency(dependency);
        observedHead = confirmed;
        observedTree = tree;
        await delivery.reconcileDeliveryPullRequest(authorize, 'unconfirmed-head');
        expect(metadata(h.newer).deliveryPr?.headSha).toBe(existingPr ? previous : undefined);
        expect(mergeWrite).not.toHaveBeenCalled();
        const pool = new PoolInvitesService({
          coordinatorUrl: 'https://coordinator.example',
          binaryBaseUrl: 'https://artifacts.example',
          shared: h.config,
          store: h.store,
          clock: h.clock,
          bus: h.bus,
          wakeup: h.services.wakeup,
          verifyGitHubIdentity: async () => null,
          publicationRemote: () => remote,
        });
        const identity = {
          scopeId: 'scope',
          runId: h.newer,
          ...h.session,
          depId: dependency.depId,
          satisfiedSha: peer,
          expectedIntegrationSha: previous,
        };
        await pool.gitState(tokens.contributor, { ...identity, action: 'prepare_peer' });
        await pool.gitState(tokens.contributor, {
          ...identity,
          action: 'confirm_peer',
          integratedSha: confirmed,
        });
        expect(metadata(h.newer).deliveryPr?.headSha).toBe(existingPr ? confirmed : undefined);
        if (obsoleteInvitation && !claimInitialQa) {
          const beforeClaim = metadata(h.newer);
          expect(beforeClaim).toMatchObject({ qaState: 'in_qa', reviewedIntegrationSha: previous });
          expect(h.store.getRunGitState(tenant, h.newer)!.integrationSha).toBe(confirmed);
          expect(beforeClaim.coordination!.invitations).toContainEqual(
            expect.objectContaining({ messageId: obsoleteInvitation.messageId, state: 'active' }),
          );
          // A cached invitation must not allocate the only QA workspace between
          // confirmation and reconciliation, even though its metadata still matches.
          await expect(
            h.service.execute('claim', tokens.other, {
              ...envelope('obsolete-before-reconciliation-qa-claim'),
              ...reviewSession,
              runId: h.newer,
              kind: 'qa',
              expectedAttempt: 0,
              expectedIntegrationSha: previous,
              invitationMessageId: obsoleteInvitation.messageId,
              processInstanceId: 'obsolete-before-reconciliation-qa-process',
            }),
          ).rejects.toMatchObject({ code: 'FORBIDDEN' });
          const placement = (h.service as unknown as { placement: SharedPlacement }).placement;
          expect(
            placement.eligible(
              reviewer,
              h.store.getSharedSession(tenant, reviewSession.sessionId)!,
              h.store.getSharedScope(tenant, 'scope')!,
              beforeClaim,
              obsoleteInvitation,
            ),
          ).toBe(false);
          expect(metadata(h.newer)).toEqual(beforeClaim);
        }
        if (obsoleteQa) {
          const beforeSubmission = metadata(h.newer);
          const acceptedTasks = h.store.listTasks(h.newer);
          expect(
            beforeSubmission.coordination!.assignments.find(
              (entry) => entry.assignmentId === obsoleteQa.assignmentId,
            )!.state,
          ).toBe('active');
          // Confirmation must reject the old verdict before delivery reconciliation fences QA.
          await expect(
            h.service.execute('qa_submit', tokens.other, {
              ...envelope('obsolete-before-reconciliation-qa-fail'),
              ...reviewSession,
              runId: h.newer,
              assignmentId: obsoleteQa.assignmentId,
              token: obsoleteQa.token,
              processInstanceId: obsoleteQa.processInstanceId,
              attempt: 0,
              reviewedIntegrationSha: previous,
              headSha: previous,
              observedTreeSha: previousTree,
              worktreeDirty: false,
              verdict: 'QA_FAIL',
              criteriaChecks: [{ criterion: 'prior revision works', passed: false }],
              commandEvidence: [{ command: 'test', exitCode: 1, evidence: 'old revision failed' }],
              findings: [],
            }),
          ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
          expect(metadata(h.newer)).toEqual(beforeSubmission);
          expect(h.store.listTasks(h.newer)).toEqual(acceptedTasks);
        }
        await delivery.reconcileDeliveryPullRequest(authorize, 'await-revalidation');
        expect(mergeWrite).not.toHaveBeenCalled();
        await delivery.advanceDelivery(authorize, 'late-peer-delivery', 'reconcile');
        if (qaStage === 'required') {
          expect(metadata(h.newer)).toMatchObject({
            qaState: 'in_qa',
            reviewedIntegrationSha: confirmed,
            reviewedIntegrationTreeSha: tree,
          });
          expect(metadata(h.newer).qaAttempt).toBe(1);
          const revalidated = metadata(h.newer);
          await delivery.advanceDelivery(authorize, 'repeat-late-peer-delivery', 'reconcile');
          expect(metadata(h.newer).qaAttempt).toBe(revalidated.qaAttempt);
          expect(metadata(h.newer).coordination!.invitations).toEqual(
            revalidated.coordination!.invitations,
          );
          if (obsoleteInvitation && !claimInitialQa) {
            expect(revalidated.coordination!.invitations).toContainEqual(
              expect.objectContaining({
                messageId: obsoleteInvitation.messageId,
                state: 'retired',
              }),
            );
            expect(
              revalidated.coordination!.assignments.filter((entry) => entry.kind === 'qa'),
            ).toEqual([]);
            expect(revalidated.coordination!.quarantines).toEqual([]);
          }
          if (obsoleteQa) {
            const current = metadata(h.newer);
            expect(
              current.coordination!.invitations.find(
                (entry) => entry.messageId === obsoleteInvitation!.messageId,
              )!.state,
            ).toBe('retired');
            const fenced = current.coordination!.assignments.find(
              (entry) => entry.assignmentId === obsoleteQa.assignmentId,
            )!;
            expect(fenced.state).toBe('fenced');
            expect(current.coordination!.quarantines).toContainEqual({
              assignmentId: fenced.assignmentId,
              scopeId: fenced.scopeId,
              poolId: fenced.poolId,
              hostId: fenced.hostId,
              workspaceId: fenced.workspaceId,
              reason: 'integration_changed',
            });
            await h.service.execute('recover', tokens.operator, {
              ...envelope('verified-before-first-pr-qa-stop'),
              runId: h.newer,
              assignmentId: fenced.assignmentId,
              expectedRevision: h.store.getCrewRevision(tenant, h.newer),
              expectedLeaseRevision: fenced.leaseRevision,
              proofKind: 'verified_stop',
              proofEvidenceDigest: hash('operator verified obsolete initial QA process terminated'),
              note: 'Verified exact superseded initial QA process termination before workspace reuse',
            });
          }
          if (concurrentPublication) {
            const oldAttempt = metadata(h.newer).qaAttempt!;
            const oldInvitation = metadata(h.newer).coordination!.invitations.findLast(
              (entry) => entry.kind === 'qa' && entry.state === 'active',
            )!;
            const oldQa = (await h.service.execute('claim', tokens.other, {
              ...envelope('prior-revalidation-qa-claim'),
              ...reviewSession,
              runId: h.newer,
              kind: 'qa',
              expectedAttempt: oldAttempt,
              expectedIntegrationSha: remotePr.headSha,
              invitationMessageId: oldInvitation.messageId,
              processInstanceId: 'prior-revalidation-qa-process',
            })) as Assignment;
            await writeFile(join(directory, 'concurrent.txt'), 'later accepted publication');
            git('add', 'concurrent.txt');
            git('commit', '-m', 'concurrent publication');
            remotePr.headSha = git('rev-parse', 'HEAD');
            tree = git('rev-parse', 'HEAD^{tree}');
            observedHead = remotePr.headSha;
            observedTree = tree;
            git('push', remote, `${remotePr.headSha}:refs/heads/${branch}`);
            // Only a coordinator-verified publication advances this durable authority.
            h.store.upsertRunGitState({
              ...h.store.getRunGitState(tenant, h.newer)!,
              integrationSha: remotePr.headSha,
            });
            await delivery.advanceDelivery(authorize, 'concurrent-publication', 'reconcile');
            expect(metadata(h.newer)).toMatchObject({
              deliveryPr: { headSha: remotePr.headSha },
              deliveryRevalidationSha: remotePr.headSha,
              qaState: 'in_qa',
              reviewedIntegrationSha: remotePr.headSha,
              reviewedIntegrationTreeSha: tree,
            });
            expect(metadata(h.newer).qaAttempt).toBeGreaterThan(oldAttempt);
            expect(
              metadata(h.newer).coordination!.invitations.find(
                (entry) => entry.messageId === oldInvitation.messageId,
              )!.state,
            ).toBe('retired');
            const fenced = metadata(h.newer).coordination!.assignments.find(
              (entry) => entry.assignmentId === oldQa.assignmentId,
            )!;
            expect(fenced.state).toBe('fenced');
            expect(metadata(h.newer).coordination!.quarantines).toContainEqual({
              assignmentId: fenced.assignmentId,
              scopeId: fenced.scopeId,
              poolId: fenced.poolId,
              hostId: fenced.hostId,
              workspaceId: fenced.workspaceId,
              reason: 'integration_changed',
            });
            const executing = h.store.getCrewRun(tenant, h.newer)!;
            for (const state of ['done', 'stopped'] as const) {
              h.store.updateCrewRun({ ...executing, state });
              const observeLeases = (
                h.service as unknown as {
                  leases: { observeLeases(record: ReturnType<typeof metadata>): void };
                }
              ).leases;
              observeLeases.observeLeases(metadata(h.newer));
              expect(metadata(h.newer).coordination!.quarantines).toContainEqual(
                expect.objectContaining({ assignmentId: fenced.assignmentId }),
              );
            }
            h.store.updateCrewRun(executing);
            const nextInvitation = metadata(h.newer).coordination!.invitations.findLast(
              (entry) => entry.kind === 'qa' && entry.state === 'active',
            )!;
            await expect(
              h.service.execute('claim', tokens.other, {
                ...envelope('unsafe-replacement-qa-claim'),
                ...reviewSession,
                runId: h.newer,
                kind: 'qa',
                expectedAttempt: metadata(h.newer).qaAttempt,
                expectedIntegrationSha: remotePr.headSha,
                invitationMessageId: nextInvitation.messageId,
                processInstanceId: 'unsafe-replacement-qa-process',
              }),
            ).rejects.toMatchObject({ code: 'CAPACITY_EXCEEDED' });
            await h.service.execute('recover', tokens.operator, {
              ...envelope('verified-prior-qa-stop'),
              runId: h.newer,
              assignmentId: fenced.assignmentId,
              expectedRevision: h.store.getCrewRevision(tenant, h.newer),
              expectedLeaseRevision: fenced.leaseRevision,
              proofKind: 'verified_stop',
              proofEvidenceDigest: hash('operator verified prior QA process terminated'),
              note: 'Verified exact superseded QA process termination before workspace reuse',
            });
            expect(metadata(h.newer).coordination!.quarantines).not.toContainEqual(
              expect.objectContaining({ assignmentId: fenced.assignmentId }),
            );
          }
          await delivery.reconcileDeliveryPullRequest(authorize, 'await-new-qa');
          expect(mergeWrite).not.toHaveBeenCalled();
          const invitation = metadata(h.newer).coordination!.invitations.findLast(
            (entry) => entry.kind === 'qa' && entry.state === 'active',
          )!;
          expect(invitation).toBeDefined();
          const assignment = (await h.service.execute('claim', tokens.other, {
            ...envelope('late-peer-qa-claim'),
            ...reviewSession,
            runId: h.newer,
            kind: 'qa',
            expectedAttempt: metadata(h.newer).qaAttempt,
            expectedIntegrationSha: remotePr.headSha,
            invitationMessageId: invitation.messageId,
            processInstanceId: 'late-peer-qa-process',
          })) as Assignment;
          if (obsoleteInvitation && !claimInitialQa)
            expect(metadata(h.newer).coordination!.assignments).toContainEqual(
              expect.objectContaining({
                assignmentId: assignment.assignmentId,
                workspaceId: 'reviewer',
              }),
            );
          await h.service.execute('qa_submit', tokens.other, {
            ...envelope('late-peer-qa-pass'),
            ...reviewSession,
            runId: h.newer,
            assignmentId: assignment.assignmentId,
            token: assignment.token,
            processInstanceId: assignment.processInstanceId,
            attempt: metadata(h.newer).qaAttempt,
            reviewedIntegrationSha: remotePr.headSha,
            headSha: remotePr.headSha,
            observedTreeSha: tree,
            worktreeDirty: false,
            verdict: 'QA_PASS',
            criteriaChecks: [{ criterion: 'peer and downstream work together', passed: true }],
            commandEvidence: [{ command: 'test', exitCode: 0, evidence: 'new revision passed' }],
            findings: [],
          });
          await delivery.advanceDelivery(authorize, 'late-peer-qa-delivery', 'reconcile');
        }
        await delivery.reconcileDeliveryPullRequest(authorize, 'prepared-head-merge');
        expect(mergeWrite).toHaveBeenCalledWith(remotePr.headSha);
        expect(metadata(h.newer).deliveryPr).toMatchObject({
          headSha: remotePr.headSha,
          mergedAt: h.clock.now().toISOString(),
        });
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    'gates new QA admission while preserving an existing owner after fallback (claimed: %s)',
    async (claimedBeforeFallback) => {
      const pact = await propose();
      const record = metadata(h.newer);
      record.qaState = 'in_qa';
      record.qaAttempt = 0;
      record.reviewedIntegrationSha = 'a'.repeat(40);
      const invitations = (h.service as unknown as { invitations: SharedInvitations }).invitations;
      invitations.publishInvitation(
        reviewer,
        {
          metadata: record,
          coordination: record.coordination!,
          run: h.store.getCrewRun(tenant, h.newer)!,
          scope: h.store.getSharedScope(tenant, 'scope')!,
        },
        'qa',
        'qa-discovery',
        'claim',
      );
      h.store.putSharedRun(record);
      const inbox = async (session = reviewSession) =>
        (await h.service.execute('inbox', tokens.other, {
          contractVersion: '1.0',
          correlationId: 'qa-inbox',
          scopeId: 'scope',
          sessionId: session.sessionId,
          generation: session.generation,
          role: 'qa',
          limit: 100,
          waitMs: 0,
        })) as { deliveries: { kind: string; messageId: string }[] };
      const invitation = (await inbox()).deliveries.find((row) => row.kind === 'qa_available')!;
      expect(invitation).toBeDefined();
      const input = {
        ...envelope('qa-claim'),
        ...reviewSession,
        runId: h.newer,
        kind: 'qa',
        expectedAttempt: 0,
        expectedIntegrationSha: record.reviewedIntegrationSha,
        invitationMessageId: invitation.messageId,
        processInstanceId: 'qa-process',
      };
      const committed = claimedBeforeFallback
        ? await h.service.execute('claim', tokens.other, input)
        : undefined;
      const ownerBeforeFallback = metadata(h.newer).coordination!.assignments.find(
        (row) => row.kind === 'qa',
      );
      h.clock.advanceMs(1000);
      await h.service.webhooks.runOnce();
      expect(h.store.getCrossCrewPact(tenant, 'scope', pact.pactId)).toMatchObject({
        kind: 'sequence',
        state: 'accepted',
      });
      expect(h.store.listCrossCrewDependencies(tenant, 'scope')).toEqual([
        expect.objectContaining({ dependentRunId: h.newer, state: 'waiting' }),
      ]);
      h.restart();
      if (claimedBeforeFallback) {
        expect(await h.service.execute('claim', tokens.other, input)).toEqual(committed);
        expect((await inbox()).deliveries).toContainEqual(invitation);
        await expect(
          h.service.execute('claim', tokens.other, {
            ...input,
            processInstanceId: 'different-qa-process',
          }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        await expect(
          h.service.execute('claim', tokens.other, { ...input, requestId: 'different-qa-claim' }),
        ).rejects.toMatchObject({ code: 'CONFLICT' });
        expect(
          metadata(h.newer).coordination!.assignments.filter((row) => row.kind === 'qa'),
        ).toEqual([ownerBeforeFallback]);
        expect(metadata(h.newer).coordination!.assignments).toContainEqual(
          expect.objectContaining({
            kind: 'qa',
            state: 'active',
            sessionId: reviewSession.sessionId,
          }),
        );
      } else {
        await expect(h.service.execute('claim', tokens.other, input)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect((await inbox()).deliveries).not.toContainEqual(invitation);
      }

      const competitor = (await h.service.execute('host_register', tokens.other, {
        ...registerInput('competing-qa-register'),
        hostId: 'competing-qa-host',
        agentId: 'competing-qa-agent',
        bootId: 'competing-qa-boot',
        roles: reviewer.roles,
        workspaceIds: ['reviewer'],
      })) as typeof reviewSession;
      expect((await inbox(competitor)).deliveries).not.toContainEqual(invitation);
      await expect(
        h.service.execute('claim', tokens.other, {
          ...input,
          sessionId: competitor.sessionId,
          generation: competitor.generation,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(h.service.execute('claim', tokens.contributor, input)).rejects.toMatchObject({
        code: 'STALE_ASSIGNMENT',
      });
      if (claimedBeforeFallback) {
        const expired = metadata(h.newer);
        expired.coordination!.assignments.find((row) => row.kind === 'qa')!.leaseExpiresAt = h.clock
          .now()
          .toISOString();
        h.store.putSharedRun(expired);
        expect((await inbox()).deliveries).not.toContainEqual(invitation);
        await expect(h.service.execute('claim', tokens.other, input)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
      }
    },
  );
});
