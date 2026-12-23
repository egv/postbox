import { describe, expect, it, vi } from 'vitest';
import type { GitHubComment, GitHubIssue } from '../../src/adapters/github';
import { loadConfig } from '../../src/config/config';
import { sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedConfiguration,
  SharedGitHubExtendedApi,
  SharedGitHubPullRequest,
  SharedPlanTask,
  SharedRepositoryIdentity,
} from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';
import {
  envelope,
  grantInput,
  hash,
  registerInput,
  scopeInput,
  tenant,
  tokens,
  workspace,
} from '../helpers/shared-026';

const task = (key: string, patch: Partial<SharedPlanTask> = {}): SharedPlanTask => ({
  key,
  title: `Task ${key}`,
  description: `Implement ${key}`,
  dependsOn: [],
  substantial: false,
  integration: false,
  role: 'worker',
  capabilities: [],
  reviewCapabilities: [],
  ...patch,
});

function gitShaOf(seed: string): string {
  return hash(seed).slice(0, 40);
}

interface SwarmHarnessOptions {
  singleTaskQaFastTrack?: boolean;
  autoMergePullRequests?: boolean;
  deterministicPeerSequencing?: boolean;
}

async function createSwarmHarness(store: Store, options: SwarmHarnessOptions = {}) {
  const clock = new FakeClock(new Date('2026-12-23T12:00:00.000Z'));
  const identity = {
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
  };
  const manifestDigest = hash('bootstrap-swarm-design');
  const workspaces = [
    workspace,
    { ...workspace, id: 'ws-planner-2' },
    { ...workspace, id: 'ws-worker-1' },
    { ...workspace, id: 'ws-worker-2' },
    { ...workspace, id: 'ws-reviewer' },
    { ...workspace, id: 'ws-qa' },
  ];

  const issues = new Map<number, GitHubIssue>([
    [
      101,
      {
        id: '101',
        number: 101,
        title: 'Issue 1: Refactor src/foo.ts',
        body: '## Acceptance Criteria\n- Refactor foo module cleanly',
        labels: ['postbox'],
        state: 'open',
        pullRequest: false,
        appCreator: false,
      },
    ],
    [
      102,
      {
        id: '102',
        number: 102,
        title: 'Issue 2: Add src/bar.ts and integrate with src/foo.ts',
        body: '## Acceptance Criteria\n- Add bar helper\n- Wire bar into foo',
        labels: ['postbox'],
        state: 'open',
        pullRequest: false,
        appCreator: false,
      },
    ],
  ]);
  const comments = new Map<number, GitHubComment[]>();
  let nextCommentId = 1000;
  let nextPrNumber = 501;
  const pullRequests = new Map<
    number,
    SharedGitHubPullRequest & {
      state: 'open' | 'closed';
      merged: boolean;
      mergeCommitSha?: string;
    }
  >();
  const branchRevisions = new Map<string, { headSha: string; treeSha: string }>();

  let mergeBehavior: 'auto' | 'pending' = 'auto';

  const upsertPullRequest = vi.fn<NonNullable<SharedGitHubExtendedApi['upsertPullRequest']>>(
    async (_scope, input, authorize) => {
      authorize?.();
      const existing = [...pullRequests.values()].find(
        (pr) => pr.headBranch === input.headBranch && pr.baseBranch === input.baseBranch,
      );
      const number = input.number ?? existing?.number ?? nextPrNumber++;
      const pr = {
        number,
        url: `https://github.com/owner/repo/pull/${number}`,
        headBranch: input.headBranch,
        baseBranch: input.baseBranch,
        headSha: input.headSha,
        state: 'open' as const,
        merged: existing?.merged ?? false,
        mergeCommitSha: existing?.mergeCommitSha,
      };
      pullRequests.set(number, pr);
      return {
        number: pr.number,
        url: pr.url,
        headBranch: pr.headBranch,
        baseBranch: pr.baseBranch,
        headSha: pr.headSha,
      };
    },
  );

  const mergePullRequestIfReady = vi.fn<
    NonNullable<SharedGitHubExtendedApi['mergePullRequestIfReady']>
  >(async (_scope, input, authorize) => {
    authorize?.();
    const pr = pullRequests.get(input.prNumber);
    if (!pr || pr.headSha !== input.expectedHeadSha) {
      return { merged: false, reason: 'not_mergeable' };
    }
    if (mergeBehavior === 'pending') {
      return { merged: false, reason: 'checks_pending' };
    }
    const sha = gitShaOf(`merged-${pr.number}-${pr.headSha}`);
    pr.merged = true;
    pr.state = 'closed';
    pr.mergeCommitSha = sha;
    return { merged: true, sha };
  });

  const getPullRequestStatus = vi.fn<NonNullable<SharedGitHubExtendedApi['getPullRequestStatus']>>(
    async (_scope, prNumber) => {
      const pr = pullRequests.get(prNumber);
      if (!pr) throw new Error(`Unknown PR ${prNumber}`);
      return { ...pr };
    },
  );

  const github = {
    verifyRepository: async () => identity,
    getIssue: async (_scope: SharedRepositoryIdentity, number: number) => {
      const issue = issues.get(number);
      if (!issue) throw new Error(`Unknown issue ${number}`);
      return structuredClone(issue);
    },
    findIssue: async (_scope: SharedRepositoryIdentity, id: string) => {
      const issue = [...issues.values()].find((entry) => entry.id === id);
      if (!issue) throw new Error(`Unknown issue id ${id}`);
      return structuredClone(issue);
    },
    parent: async () => undefined,
    relation: async () => [] as string[],
    createIssue: async (_scope: SharedRepositoryIdentity, title: string, body: string) => {
      const number = 200 + issues.size;
      const created: GitHubIssue = {
        id: String(number),
        number,
        title,
        body,
        labels: [],
        state: 'open',
        pullRequest: false,
        appCreator: true,
      };
      issues.set(number, created);
      return structuredClone(created);
    },
    updateIssue: async (
      _scope: SharedRepositoryIdentity,
      number: number,
      patch: { title?: string; body?: string; state?: 'open' | 'closed' },
    ) => {
      const issue = issues.get(number)!;
      if (patch.title !== undefined) issue.title = patch.title;
      if (patch.body !== undefined) issue.body = patch.body;
      if (patch.state !== undefined) issue.state = patch.state;
      return structuredClone(issue);
    },
    listComments: async (_scope: SharedRepositoryIdentity, issueNumber: number) =>
      structuredClone(comments.get(issueNumber) ?? []),
    createComment: async (_scope: SharedRepositoryIdentity, issueNumber: number, body: string) => {
      const comment: GitHubComment = {
        id: String(++nextCommentId),
        body,
        appCreator: true,
      };
      const list = comments.get(issueNumber) ?? [];
      list.push(comment);
      comments.set(issueNumber, list);
      return structuredClone(comment);
    },
    updateComment: async (_scope: SharedRepositoryIdentity, commentId: string, body: string) => {
      for (const list of comments.values()) {
        const found = list.find((c) => c.id === commentId);
        if (found) {
          found.body = body;
          return structuredClone(found);
        }
      }
      throw new Error(`Unknown comment ${commentId}`);
    },
    addSubIssue: async () => {},
    addBlockedBy: async () => {},
    syncIssueLabels: async (
      _scope: SharedRepositoryIdentity,
      number: number,
      { add, remove }: { add: string[]; remove: string[] },
      authorize: () => void,
    ) => {
      authorize();
      const issue = issues.get(number)!;
      issue.labels = issue.labels.filter((name: string) => !remove.includes(name));
      for (const label of add) {
        if (!issue.labels.includes(label)) issue.labels.push(label);
      }
    },
    getIntegrationRevision: async (_scope: SharedRepositoryIdentity, branch: string) => {
      const rev = branchRevisions.get(branch);
      if (!rev) throw new Error(`Missing branch revision for ${branch}`);
      return rev;
    },
    listPullRequests: async (_scope: SharedRepositoryIdentity, head: string, base: string) =>
      [...pullRequests.values()]
        .filter((pr) => pr.headBranch === head && pr.baseBranch === base)
        .map(({ number, url, headBranch, baseBranch, headSha }) => ({
          number,
          url,
          headBranch,
          baseBranch,
          headSha,
        })),
    upsertPullRequest,
    mergePullRequestIfReady,
    getPullRequestStatus,
  } as unknown as NonNullable<SharedConfiguration['github']>;

  const shared: SharedConfiguration & { deterministicPeerSequencing?: boolean } = {
    collaborationId: 'collaboration',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 9),
    artifactOrigins: ['https://artifacts.example'],
    singleTaskQaFastTrack: options.singleTaskQaFastTrack ?? true,
    autoMergePullRequests: options.autoMergePullRequests ?? true,
    deterministicPeerSequencing: options.deterministicPeerSequencing ?? true,
    credentials: [
      {
        id: 'operator',
        audience: 'shared-v1',
        tokenHash: hash(tokens.operator),
        userId: 'operator',
        poolId: null,
        scopeIds: ['scope'],
        permissions: ['operator', 'audit', 'reconcile'],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: [],
        capabilities: [],
        workspaces: [],
        maxConcurrent: 1,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
      {
        id: 'contributor',
        audience: 'shared-v1',
        tokenHash: hash(tokens.contributor),
        userId: 'contributor',
        poolId: 'pool-a',
        scopeIds: ['scope'],
        permissions: ['contribute', 'plan'],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: ['planner', 'worker'],
        capabilities: ['typescript'],
        workspaces: workspaces.slice(0, 4),
        maxConcurrent: 4,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
      {
        id: 'reviewer',
        audience: 'shared-v1',
        tokenHash: hash(tokens.other),
        userId: 'reviewer-user',
        poolId: 'pool-b',
        scopeIds: ['scope'],
        permissions: ['contribute'],
        repositories: [{ installationId: '10', repositoryId: '20' }],
        roles: ['reviewer'],
        capabilities: ['typescript', 'qa'],
        workspaces: workspaces.slice(4),
        maxConcurrent: 2,
        expiresAt: '2099-01-01T00:00:00.000Z',
        revokedAt: null,
      },
    ],
    acceptedDesigns: [
      {
        receiptId: 'design',
        registryRevision: 1,
        enabled: true,
        authorizedScopeIds: ['scope'],
        receipt: {
          id: 'design',
          runId: 'design-run',
          taskId: 'design-task',
          attempt: 0,
          authorMemberId: 'design-author',
          reviewerMemberId: 'design-reviewer',
          reviewerUserId: 'design-review-user',
          manifestDigest,
          decision: 'SHIP',
          proofEvidenceDigest: hash('proof'),
          validatedByOperatorId: 'operator',
        },
      },
    ],
    verifyRepository: async () => identity,
    github,
  };

  const services = buildServices(
    { ...loadConfig({ AUTH_MODE: 'local' }), listenerProfile: 'shared', shared },
    store,
    clock,
  );
  const service = services.shared!;
  await service.webhooks.stop();

  await service.execute('scope_put', tokens.operator, {
    ...scopeInput(),
    eligibleLabel: 'postbox',
    baseBranch: 'main',
  });
  await service.execute('grant_put', tokens.contributor, {
    ...grantInput('contrib-grant'),
    roles: ['planner', 'worker'],
    capabilities: ['typescript'],
    workspaces: workspaces.slice(0, 4),
    maxConcurrent: 4,
  });
  await service.execute('grant_put', tokens.other, {
    ...grantInput('reviewer-grant'),
    poolId: 'pool-b',
    roles: ['reviewer'],
    capabilities: ['typescript', 'qa'],
    workspaces: workspaces.slice(4),
    maxConcurrent: 2,
  });

  const workerSession = (await service.execute('host_register', tokens.contributor, {
    ...registerInput('reg-worker'),
    hostId: 'host-a',
    agentId: 'agent-worker',
    roles: ['planner', 'worker'],
    capabilities: ['typescript'],
    workspaceIds: workspaces.slice(0, 4).map((w) => w.id),
    maxConcurrent: 4,
  })) as { sessionId: string; generation: number };

  const reviewerSession = (await service.execute('host_register', tokens.other, {
    ...registerInput('reg-reviewer'),
    hostId: 'host-b',
    agentId: 'agent-reviewer',
    roles: ['reviewer'],
    capabilities: ['typescript'],
    workspaceIds: ['ws-reviewer'],
    maxConcurrent: 2,
  })) as { sessionId: string; generation: number };

  const qaSession = (await service.execute('host_register', tokens.other, {
    ...registerInput('reg-qa'),
    hostId: 'host-qa',
    agentId: 'agent-qa',
    roles: [],
    capabilities: ['qa'],
    workspaceIds: ['ws-qa'],
    maxConcurrent: 1,
  })) as { sessionId: string; generation: number };

  let reqCounter = 0;
  const nextEnv = (prefix: string) => envelope(`${prefix}-${++reqCounter}`);

  async function admitIssue(issueNumber: number): Promise<string> {
    const res = (await service.execute('admit', tokens.operator, {
      ...nextEnv(`admit-${issueNumber}`),
      scopeId: 'scope',
      parentIssueId: String(issueNumber),
      parentIssueNumber: issueNumber,
    })) as { runId: string };
    return res.runId;
  }

  async function planRun(
    runId: string,
    proposal: { territory?: string[]; contracts?: string[]; tasks: SharedPlanTask[] },
  ) {
    const metadata = store.getSharedRun(tenant, runId)!;
    const invite = metadata.coordination!.invitations.find(
      (i) => i.kind === 'planning' && i.state === 'active',
    )!;
    const assignment = (await service.execute('claim', tokens.contributor, {
      ...nextEnv(`claim-plan-${runId}`),
      sessionId: workerSession.sessionId,
      generation: workerSession.generation,
      runId,
      kind: 'planning',
      invitationMessageId: invite.messageId,
      expectedPlanningAttempt: metadata.planningAttempt,
      designReviewReceiptId: 'design',
      processInstanceId: `planner-${runId}`,
    })) as {
      assignmentId: string;
      token: string;
      processInstanceId: string;
      planningAttempt: number;
    };

    return service.execute('plan', tokens.contributor, {
      ...nextEnv(`plan-${runId}`),
      sessionId: workerSession.sessionId,
      generation: workerSession.generation,
      runId,
      assignmentId: assignment.assignmentId,
      token: assignment.token,
      processInstanceId: assignment.processInstanceId,
      planningAttempt: assignment.planningAttempt,
      expectedRevision: store.getCrewRevision(tenant, runId),
      designManifestDigest: manifestDigest,
      designReviewReceiptId: 'design',
      expectedDesignRegistryRevision: 1,
      ...proposal,
    });
  }

  function nativeTaskId(runId: string, key: string): string {
    const entry = Object.entries(store.getSharedRun(tenant, runId)!.taskLabels).find(
      ([, label]) => label.key === key,
    );
    if (!entry) throw new Error(`Task key ${key} not found in ${runId}`);
    return entry[0];
  }

  async function executeAndShipTask(runId: string, taskKey: string, baseSha = gitShaOf('base')) {
    const taskId = nativeTaskId(runId, taskKey);
    const metadata = store.getSharedRun(tenant, runId)!;
    const workInvite = metadata.coordination!.invitations.find(
      (i) => i.kind === 'work' && i.taskId === taskId && i.state === 'active',
    );
    expect(workInvite, `Expected active work invitation for ${taskKey}`).toBeDefined();

    const workClaim = (await service.execute('claim', tokens.contributor, {
      ...nextEnv(`claim-work-${taskKey}`),
      sessionId: workerSession.sessionId,
      generation: workerSession.generation,
      runId,
      kind: 'work',
      taskId,
      invitationMessageId: workInvite!.messageId,
      expectedAttempt: 0,
      processInstanceId: `worker-${taskId}`,
    })) as { assignmentId: string; token: string; processInstanceId: string };

    const reviewedSha = gitShaOf(`commit-${runId}-${taskKey}`);
    const sourceDigest = hash(reviewedSha);
    const evidenceDigest = hash(`evidence-${reviewedSha}`);

    const now = clock.now().toISOString();
    const existingPin = store.getRunGitState(tenant, runId);
    if (!existingPin) {
      store.upsertRunGitState({
        tenantId: tenant,
        crewRunId: runId,
        baseBranch: 'main',
        baseSha,
        integrationBranch: `postbox/run-${runId}`,
        integrationSha: baseSha,
        updatedAt: now,
      });
    }
    store.upsertTaskAttemptGit({
      tenantId: tenant,
      crewRunId: runId,
      taskId,
      attempt: 0,
      baseSha: store.getRunGitState(tenant, runId)!.integrationSha,
      reviewedSha,
      integratedSha: null,
      rescueRef: null,
      updatedAt: now,
    });

    await service.execute('outcome', tokens.contributor, {
      ...nextEnv(`outcome-${taskKey}`),
      sessionId: workerSession.sessionId,
      generation: workerSession.generation,
      runId,
      taskId,
      attempt: 0,
      assignmentId: workClaim.assignmentId,
      token: workClaim.token,
      processInstanceId: workClaim.processInstanceId,
      outcome: 'completed',
      sourceDigest,
      evidenceDigest,
      checks: [{ name: 'test', status: 'pass', evidenceDigest }],
      artifacts: [
        {
          kind: 'source',
          uri: `https://artifacts.example/${runId}/${taskKey}/source`,
          digest: sourceDigest,
          shareWithTaskIds: [taskId],
        },
        {
          kind: 'evidence',
          uri: `https://artifacts.example/${runId}/${taskKey}/evidence`,
          digest: evidenceDigest,
          shareWithTaskIds: [taskId],
        },
      ],
    });

    const afterOutcome = store.getSharedRun(tenant, runId)!;
    const reviewInvite = afterOutcome.coordination!.invitations.find(
      (i) => i.kind === 'review' && i.taskId === taskId && i.state === 'active',
    );
    expect(reviewInvite, `Expected active review invitation for ${taskKey}`).toBeDefined();

    const reviewClaim = (await service.execute('claim', tokens.other, {
      ...nextEnv(`claim-review-${taskKey}`),
      sessionId: reviewerSession.sessionId,
      generation: reviewerSession.generation,
      runId,
      kind: 'review',
      taskId,
      invitationMessageId: reviewInvite!.messageId,
      expectedAttempt: 0,
      expectedSourceDigest: sourceDigest,
      processInstanceId: `reviewer-${taskId}`,
    })) as { assignmentId: string; token: string; processInstanceId: string };

    await service.execute('review', tokens.other, {
      ...nextEnv(`review-${taskKey}`),
      sessionId: reviewerSession.sessionId,
      generation: reviewerSession.generation,
      runId,
      taskId,
      attempt: 0,
      assignmentId: reviewClaim.assignmentId,
      token: reviewClaim.token,
      processInstanceId: reviewClaim.processInstanceId,
      sourceDigest,
      evidenceDigest,
      decision: 'SHIP',
      feedback: 'Clean implementation and passing verification checks',
    });

    const integratedSha = gitShaOf(`integrated-${runId}-${taskKey}`);
    const treeSha = gitShaOf(`tree-${runId}-${taskKey}`);
    const branch = `postbox/run-${runId}`;
    branchRevisions.set(branch, { headSha: integratedSha, treeSha });
    store.upsertTaskAttemptGit({
      ...store.getTaskAttemptGit(tenant, runId, taskId, 0)!,
      integratedSha,
      updatedAt: clock.now().toISOString(),
    });
    const currentGitState = store.getRunGitState(tenant, runId)!;
    store.upsertRunGitState({
      crewRunId: currentGitState.crewRunId,
      tenantId: currentGitState.tenantId,
      baseBranch: currentGitState.baseBranch,
      baseSha: currentGitState.baseSha,
      integrationBranch: currentGitState.integrationBranch,
      integrationSha: integratedSha,
      updatedAt: clock.now().toISOString(),
    });
    return { taskId, integratedSha, treeSha };
  }

  async function reconcileRun(runId: string) {
    return service.execute('reconcile', tokens.operator, {
      ...nextEnv(`reconcile-${runId}`),
      runId,
    });
  }

  async function getStatus(runId: string) {
    const view = (await service.execute('status', tokens.operator, {
      contractVersion: '1.0',
      correlationId: 'swarm-status',
      runId,
    })) as Record<string, unknown>;
    expect(conforms(sharedDefinition('StatusView'), view)).toBe(true);
    return view;
  }

  return {
    store,
    clock,
    service,
    issues,
    pullRequests,
    branchRevisions,
    qaSession,
    upsertPullRequest,
    mergePullRequestIfReady,
    getPullRequestStatus,
    setMergeBehavior(mode: 'auto' | 'pending') {
      mergeBehavior = mode;
    },
    nextEnv,
    admitIssue,
    planRun,
    nativeTaskId,
    executeAndShipTask,
    reconcileRun,
    getStatus,
  };
}

describe.each(['memory', 'sqlite'] as const)(
  '%s autonomous dogfood swarm (B3 + B4b)',
  (storeKind) => {
    const makeStore = () =>
      storeKind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');

    it('runs disjoint tasks in parallel, blocks overlapping tasks on older-run-wins wait-for-merge, fast-tracks 1-task QA, auto-merges PR, and unblocks downstream run', async () => {
      const store = makeStore();
      try {
        const h = await createSwarmHarness(store);

        // 1. Admit Issue #1 (older) and Issue #2 (younger).
        const run1 = await h.admitIssue(101);
        h.clock.advanceMs(1_000);
        const run2 = await h.admitIssue(102);

        // Issue #1 plans 1 task on src/foo.ts.
        await h.planRun(run1, {
          territory: ['src/foo.ts'],
          tasks: [task('foo-refactor', { territory: ['src/foo.ts'], integration: true })],
        });

        // Issue #2 plans 2 tasks without any explicit peerRelations:
        // - Task 2A on src/bar.ts (disjoint from Issue #1)
        // - Task 2B on src/foo.ts (overlaps Issue #1)
        await h.planRun(run2, {
          territory: ['src/bar.ts', 'src/foo.ts'],
          tasks: [
            task('task-2a', { territory: ['src/bar.ts'] }),
            task('task-2b', {
              territory: ['src/foo.ts'],
              dependsOn: ['task-2a'],
              integration: true,
            }),
          ],
        });

        const task2AId = h.nativeTaskId(run2, 'task-2a');
        const task2BId = h.nativeTaskId(run2, 'task-2b');

        // 2. Verify zero stalled `proposed` pacts: deterministic older-run-wins created an
        //    accepted sequence pact + waiting cross-crew dependency ONLY on Task 2B.
        const pacts = store.listCrossCrewPacts(tenant, 'scope');
        expect(pacts).toHaveLength(1);
        expect(pacts[0]).toMatchObject({
          kind: 'sequence',
          state: 'accepted',
          proposerRunId: run2,
          targetRunId: run1,
          decidedBy: 'cross-crew:hybrid',
        });

        const deps = store.listCrossCrewDependencies(tenant, 'scope', { dependentRunId: run2 });
        expect(deps).toHaveLength(1);
        expect(deps[0]).toMatchObject({
          dependentRunId: run2,
          dependentTaskId: task2BId,
          upstreamRunId: run1,
          gitMode: 'wait_only',
          state: 'waiting',
        });

        expect(store.listTaskDecisions(tenant, run2)).toContainEqual(
          expect.objectContaining({
            taskId: task2BId,
            decisionClass: 'B',
            decidedBy: 'cross-crew:hybrid',
          }),
        );

        // Task 2A is immediately ready while Task 2B is blocked.
        expect(store.getTask(tenant, task2AId)?.state).toBe('ready');
        expect(store.getTask(tenant, task2BId)?.state).toBe('blocked');

        // Task 2A executes and passes SHIP review in parallel while Issue #1 is still running!
        await h.executeAndShipTask(run2, 'task-2a');

        // Now Task 2B's intra-run prerequisite (Task 2A) is shipped, so Task 2B is held SOLELY
        // by the waiting cross-crew dependency on Issue #1: waitReason === 'waiting_on_peer_run'.
        expect(store.getTask(tenant, task2BId)?.state).toBe('blocked');
        const run2WaitingStatus = await h.getStatus(run2);
        expect(run2WaitingStatus).toMatchObject({
          state: 'executing',
          waitReason: 'waiting_on_peer_run',
          ownerNeeded: false,
        });

        // 3. Issue #1 completes its single task + independent SHIP review.
        const { integratedSha: run1Sha } = await h.executeAndShipTask(run1, 'foo-refactor');

        // Reconcile Issue #1:
        // - B3: 1-task run fast-tracks past LLM QA (zero QA invitations!)
        // - B4: opens PR #501, auto-merges via mergePullRequestIfReady, records mergedAt,
        //       satisfies Issue #2's cross-crew dependency, and unblocks Task 2B to ready!
        await h.reconcileRun(run1);

        const run1Meta = store.getSharedRun(tenant, run1)!;
        expect(run1Meta.coordination!.invitations.filter((inv) => inv.kind === 'qa')).toHaveLength(
          0,
        );
        expect(run1Meta.qaState).not.toBe('in_qa');
        expect(h.upsertPullRequest).toHaveBeenCalledTimes(1);
        expect(h.mergePullRequestIfReady).toHaveBeenCalledWith(
          expect.objectContaining({ owner: 'owner', repository: 'repo' }),
          {
            prNumber: 501,
            expectedHeadSha: run1Sha,
            mergeMethod: 'squash',
          },
          expect.any(Function),
        );
        expect(run1Meta.deliveryPr).toMatchObject({
          prNumber: 501,
          headSha: run1Sha,
          mergedAt: expect.any(String),
          mergeCommitSha: expect.stringMatching(/^[a-f0-9]{40}$/),
        });

        const run1DoneStatus = await h.getStatus(run1);
        expect(run1DoneStatus).toMatchObject({
          state: 'done',
          stage: 'delivered',
        });

        // Issue #2's cross-crew dependency is now satisfied and Task 2B is immediately ready!
        const updatedDeps = store.listCrossCrewDependencies(tenant, 'scope', {
          dependentRunId: run2,
        });
        expect(updatedDeps).toEqual([
          expect.objectContaining({
            dependentRunId: run2,
            dependentTaskId: task2BId,
            upstreamRunId: run1,
            state: 'satisfied',
            satisfiedBranch: 'main',
            satisfiedSha: run1Meta.deliveryPr!.mergeCommitSha,
          }),
        ]);
        expect(store.getTask(tenant, task2BId)?.state).toBe('ready');
        const run2UnblockedStatus = await h.getStatus(run2);
        expect(run2UnblockedStatus).toMatchObject({
          state: 'executing',
          waitReason: 'none',
          ownerNeeded: false,
        });

        // 4. Issue #2 now executes Task 2B and ships it; as a 2-task run, Issue #2 STILL enters
        //    integrated QA (`in_qa`) instead of fast-tracking, proving B3 only fast-tracks 1-task runs!
        const { integratedSha: run2Sha, treeSha: run2Tree } = await h.executeAndShipTask(
          run2,
          'task-2b',
          run1Meta.deliveryPr!.mergeCommitSha,
        );
        await h.reconcileRun(run2);

        const run2InQaMeta = store.getSharedRun(tenant, run2)!;
        expect(run2InQaMeta.qaState).toBe('in_qa');
        const qaInvite = run2InQaMeta.coordination!.invitations.find(
          (inv) => inv.kind === 'qa' && inv.state === 'active',
        );
        expect(qaInvite).toBeDefined();

        // Complete QA on Issue #2 and verify it opens PR #502 and auto-merges cleanly too.
        const qaClaim = (await h.service.execute('claim', tokens.other, {
          ...h.nextEnv('claim-qa-run2'),
          sessionId: h.qaSession.sessionId,
          generation: h.qaSession.generation,
          runId: run2,
          kind: 'qa',
          invitationMessageId: qaInvite!.messageId,
          expectedAttempt: 0,
          expectedIntegrationSha: run2Sha,
          processInstanceId: `qa-${run2}`,
        })) as { assignmentId: string; token: string; processInstanceId: string };

        const qaView = await h.service.execute('qa_submit', tokens.other, {
          ...h.nextEnv('qa-submit-run2'),
          sessionId: h.qaSession.sessionId,
          generation: h.qaSession.generation,
          runId: run2,
          attempt: 0,
          assignmentId: qaClaim.assignmentId,
          token: qaClaim.token,
          processInstanceId: qaClaim.processInstanceId,
          reviewedIntegrationSha: run2Sha,
          headSha: run2Sha,
          observedTreeSha: run2Tree,
          worktreeDirty: false,
          verdict: 'QA_PASS',
          criteriaChecks: [
            { criterion: 'Add bar helper', passed: true, evidence: 'Bar helper verified' },
            { criterion: 'Wire bar into foo', passed: true, evidence: 'Foo integration verified' },
          ],
          commandEvidence: [{ command: 'npm test', exitCode: 0, evidence: 'all tests green' }],
          findings: [],
        });
        expect(conforms(sharedDefinition('QaSubmitView'), qaView)).toBe(true);

        const run2FinalMeta = store.getSharedRun(tenant, run2)!;
        expect(run2FinalMeta.deliveryPr).toMatchObject({
          prNumber: 502,
          headSha: run2Sha,
          mergedAt: expect.any(String),
          mergeCommitSha: expect.stringMatching(/^[a-f0-9]{40}$/),
        });
      } finally {
        store.close();
      }
    });

    it('falls back to getPullRequestStatus when checks are pending and propagates upstream quarantine to upstream_failed', async () => {
      const store = makeStore();
      try {
        const h = await createSwarmHarness(store);
        h.setMergeBehavior('pending');

        const run1 = await h.admitIssue(101);
        h.clock.advanceMs(1_000);
        const run2 = await h.admitIssue(102);

        await h.planRun(run1, {
          tasks: [task('t1', { territory: ['src/foo.ts'], integration: true })],
        });
        await h.planRun(run2, {
          tasks: [task('t2', { territory: ['src/foo.ts'], integration: true })],
        });

        const task2Id = h.nativeTaskId(run2, 't2');
        expect(store.getTask(tenant, task2Id)?.state).toBe('blocked');
        expect(await h.getStatus(run2)).toMatchObject({
          waitReason: 'waiting_on_peer_run',
          ownerNeeded: false,
        });

        // Issue #1 finishes work and opens PR #501, but checks are still pending.
        await h.executeAndShipTask(run1, 't1');
        await h.reconcileRun(run1);

        expect(store.getSharedRun(tenant, run1)?.deliveryPr?.mergedAt).toBeUndefined();
        expect(store.getTask(tenant, task2Id)?.state).toBe('blocked');

        // Simulate external GitHub merge detected via getPullRequestStatus on next reconcile.
        const pr501 = h.pullRequests.get(501)!;
        pr501.merged = true;
        pr501.state = 'closed';
        pr501.mergeCommitSha = gitShaOf('external-merge-501');

        await h.reconcileRun(run1);
        expect(h.getPullRequestStatus).toHaveBeenCalledWith(expect.anything(), 501);
        expect(store.getSharedRun(tenant, run1)?.deliveryPr).toMatchObject({
          mergedAt: expect.any(String),
          mergeCommitSha: pr501.mergeCommitSha,
        });
        expect(store.getTask(tenant, task2Id)?.state).toBe('ready');

        // Now verify upstream quarantine failure propagation on a third overlapping issue pair.
        h.issues.set(103, {
          id: '103',
          number: 103,
          title: 'Issue 3: Upstream',
          body: 'Upstream work',
          labels: ['postbox'],
          state: 'open',
          pullRequest: false,
          appCreator: false,
        });
        h.issues.set(104, {
          id: '104',
          number: 104,
          title: 'Issue 4: Downstream',
          body: 'Downstream work',
          labels: ['postbox'],
          state: 'open',
          pullRequest: false,
          appCreator: false,
        });
        const run3 = await h.admitIssue(103);
        h.clock.advanceMs(1_000);
        const run4 = await h.admitIssue(104);
        await h.planRun(run3, {
          tasks: [task('t3', { territory: ['src/shared.ts'], integration: true })],
        });
        await h.planRun(run4, {
          tasks: [task('t4', { territory: ['src/shared.ts'], integration: true })],
        });

        // Opt Issue #3 out on GitHub so observeRemote quarantines run3.
        h.issues.get(103)!.labels = [];
        await h.reconcileRun(run3);

        const run4Deps = store.listCrossCrewDependencies(tenant, 'scope', {
          dependentRunId: run4,
        });
        expect(run4Deps).toEqual([
          expect.objectContaining({
            upstreamRunId: run3,
            dependentRunId: run4,
            state: 'upstream_failed',
          }),
        ]);
        expect(await h.getStatus(run4)).toMatchObject({
          waitReason: 'waiting_on_operator_triage',
          ownerNeeded: false,
        });
      } finally {
        store.close();
      }
    });

    it('skips >24h closed runs in crossCrewRunSources unless unmerged deliveryPr or waiting dependency exists', async () => {
      const store = makeStore();
      try {
        const h = await createSwarmHarness(store);
        const oldClosed = await h.admitIssue(101);
        await h.planRun(oldClosed, {
          tasks: [task('old-task', { territory: ['src/old.ts'], integration: true })],
        });
        const oldUnmerged = await h.admitIssue(102);
        await h.planRun(oldUnmerged, {
          tasks: [task('unmerged-task', { territory: ['src/unmerged.ts'], integration: true })],
        });

        const oldIso = '2026-12-20T00:00:00.000Z'; // >24h before 2026-12-23T12:00:00Z
        store.updateCrewRun({
          ...store.getCrewRun(tenant, oldClosed)!,
          state: 'done',
          updatedAt: oldIso,
        });
        store.updateCrewRun({
          ...store.getCrewRun(tenant, oldUnmerged)!,
          state: 'done',
          updatedAt: oldIso,
        });
        store.putSharedRun({
          ...store.getSharedRun(tenant, oldUnmerged)!,
          deliveryPr: {
            runId: oldUnmerged,
            prNumber: 777,
            prUrl: 'https://github.com/owner/repo/pull/777',
            headBranch: `postbox/run-${oldUnmerged}`,
            headSha: gitShaOf('unmerged-777'),
            baseBranch: 'main',
            updatedAt: oldIso,
          },
        });

        const listTasksSpy = vi.spyOn(store, 'listTasks');
        const listDecisionsSpy = vi.spyOn(store, 'listTaskDecisions');
        const getGitStateSpy = vi.spyOn(store, 'getRunGitState');

        await h.service.execute('blackboard', tokens.operator, {
          ...h.nextEnv('blackboard-check'),
          scopeId: 'scope',
        });

        expect(listTasksSpy).not.toHaveBeenCalledWith(oldClosed);
        expect(listDecisionsSpy).not.toHaveBeenCalledWith(tenant, oldClosed);
        expect(getGitStateSpy).not.toHaveBeenCalledWith(tenant, oldClosed);

        expect(listTasksSpy).toHaveBeenCalledWith(oldUnmerged);
        expect(listDecisionsSpy).toHaveBeenCalledWith(tenant, oldUnmerged);
        expect(getGitStateSpy).toHaveBeenCalledWith(tenant, oldUnmerged);
      } finally {
        store.close();
      }
    });
  },
);
