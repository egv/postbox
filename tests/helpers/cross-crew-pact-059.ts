import type { GitHubComment } from '../../src/adapters/github';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type { CrossCrewPact, ProjectBlackboardSnapshot } from '../../src/domain/cross-crew';
import type {
  SharedConfiguration,
  SharedGitHubAdapter,
  SharedClaimInput,
  SharedPactProposeInput,
  SharedPactRespondInput,
} from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import type { CrossCrewPactRun } from '../../src/services/cross-crew-pacts';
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
} from './shared-026';

type PactAssignment = {
  assignmentId: string;
  runId: string;
  token: string;
  processInstanceId: string;
  pactId: string;
  pactRound: 1 | 2;
};

type PlanningAssignment = {
  assignmentId: string;
  runId: string;
  planningAttempt: number;
  token: string;
  processInstanceId: string;
  leaseRevision: number;
  projectBlackboard: ProjectBlackboardSnapshot;
};
type PlanningClaimInput = Extract<SharedClaimInput, { kind: 'planning' }>;

export async function pactHarness(kind: 'memory' | 'sqlite' | Store = 'memory') {
  let store: Store =
    typeof kind === 'string'
      ? kind === 'memory'
        ? new MemoryStore()
        : new SqliteStore(':memory:')
      : kind;
  const clock = new FakeClock(new Date('2026-12-20T12:00:00.000Z'));
  const workspaces = [workspace, { ...workspace, id: 'planner-2' }, { ...workspace, id: 'worker' }];
  const manifestDigest = hash('accepted design');
  const identity = { installationId: '10', repositoryId: '20', owner: 'owner', repository: 'repo' };
  // Admission reads only these methods; no network or listener is used.
  const github: Pick<
    NonNullable<SharedConfiguration['github']>,
    'verifyRepository' | 'getIssue'
  > = {
    verifyRepository: async () => identity,
    getIssue: async (_scope, number) => ({
      id: String(number),
      number,
      title: number === 30 ? 'Billing schema' : 'Billing consumer',
      body: 'Private full issue context',
      labels: ['crew'],
      state: 'open',
      pullRequest: false,
      appCreator: false,
    }),
  };
  const config: SharedConfiguration = {
    collaborationId: 'collaboration',
    keyId: 'test-key',
    replayKey: Buffer.alloc(32, 7),
    credentials: (['operator', 'contributor'] as const).map((id) => ({
      id,
      audience: 'shared-v1',
      tokenHash: hash(tokens[id]),
      userId: id,
      poolId: id === 'operator' ? null : 'pool-a',
      scopeIds: id === 'operator' ? ['scope', 'other-scope'] : ['scope'],
      permissions: id === 'operator' ? ['operator', 'audit'] : ['contribute', 'plan'],
      repositories: [{ installationId: '10', repositoryId: '20' }],
      roles: ['planner', 'worker', 'reviewer'],
      capabilities: ['typescript'],
      workspaces,
      maxConcurrent: 3,
      expiresAt: '2099-01-01T00:00:00.000Z',
      revokedAt: null,
    })),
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
    github: github as SharedConfiguration['github'],
  };
  let services = buildServices(
    { ...loadConfig({ AUTH_MODE: 'local' }), listenerProfile: 'shared', shared: config },
    store,
    clock,
  );
  let service = services.shared!;
  const restart = (nextStore = store) => {
    store = nextStore;
    services = buildServices(
      { ...loadConfig({ AUTH_MODE: 'local' }), listenerProfile: 'shared', shared: config },
      store,
      clock,
    );
    service = services.shared!;
  };
  await service.execute('scope_put', tokens.operator, scopeInput());
  await service.execute('scope_put', tokens.operator, {
    ...scopeInput('other-scope'),
    scopeId: 'other-scope',
  });
  await service.execute('grant_put', tokens.contributor, {
    ...grantInput(),
    workspaces,
    maxConcurrent: 3,
  });
  const { sessionId, generation } = (await service.execute('host_register', tokens.contributor, {
    ...registerInput(),
    workspaceIds: workspaces.map(({ id }) => id),
    maxConcurrent: 3,
  })) as { sessionId: string; generation: number };
  const session = { sessionId, generation };

  async function admit(number: number) {
    const result = (await service.execute('admit', tokens.operator, {
      ...envelope('admit-' + number),
      scopeId: 'scope',
      parentIssueId: String(number),
      parentIssueNumber: number,
    })) as { runId: string };
    return result.runId;
  }
  function claimInput(runId: string, requestId = 'claim-newer'): PlanningClaimInput {
    const metadata = store.getSharedRun(tenant, runId)!;
    const invitation = metadata.coordination!.invitations.find(
      (row) => row.kind === 'planning' && row.state === 'active',
    )!;
    return {
      ...envelope(requestId),
      contractVersion: '1.0',
      ...session,
      runId,
      kind: 'planning',
      invitationMessageId: invitation.messageId,
      expectedPlanningAttempt: metadata.planningAttempt,
      designReviewReceiptId: 'design',
      processInstanceId: requestId,
    };
  }
  async function claim(input: PlanningClaimInput) {
    return (await service.execute('claim', tokens.contributor, input)) as PlanningAssignment;
  }
  async function plan(assignment: PlanningAssignment) {
    await service.execute('plan', tokens.contributor, {
      ...envelope('plan-' + assignment.runId),
      ...session,
      runId: assignment.runId,
      assignmentId: assignment.assignmentId,
      token: assignment.token,
      processInstanceId: assignment.processInstanceId,
      planningAttempt: assignment.planningAttempt,
      expectedRevision: store.getCrewRevision(tenant, assignment.runId),
      designManifestDigest: manifestDigest,
      designReviewReceiptId: 'design',
      expectedDesignRegistryRevision: 1,
      territory: ['src/schema/' + assignment.runId, 'src/independent/' + assignment.runId],
      contracts: [],
      tasks: [
        {
          key: 'schema',
          title: 'Shared schema',
          description: 'Create the charge table',
          dependsOn: [],
          substantial: false,
          integration: false,
          role: 'worker',
          capabilities: [],
          reviewCapabilities: [],
          territory: ['src/schema/' + assignment.runId],
          contracts: [],
        },
        {
          key: 'independent',
          title: 'Independent work',
          description: 'Unrelated work',
          dependsOn: [],
          substantial: false,
          integration: false,
          role: 'worker',
          capabilities: [],
          reviewCapabilities: [],
          territory: ['src/independent/' + assignment.runId],
          contracts: [],
        },
        {
          key: 'integration',
          title: 'Integrate',
          description: 'Integrate the work',
          dependsOn: ['schema', 'independent'],
          substantial: false,
          integration: true,
          role: 'worker',
          capabilities: [],
          reviewCapabilities: [],
          territory: ['src/integration/' + assignment.runId],
          contracts: [],
        },
      ],
    });
  }
  const older = await admit(30);
  const olderAssignment = await claim(claimInput(older, 'claim-older'));
  await plan(olderAssignment);
  clock.advanceMs(1000);
  const newer = await admit(31);
  const input = claimInput(newer);
  const newerAssignment = await claim(input);
  await plan(newerAssignment);
  const taskId = (runId: string, key = 'schema') => {
    const labels = store.getSharedRun(tenant, runId)!.taskLabels;
    return Object.entries(labels).find(([, label]) => label.key === key)![0];
  };
  // Model newly discovered overlap after both real plans committed, leaving the
  // API under test responsible for the first durable pact.
  for (const runId of [older, newer]) {
    const metadata = store.getSharedRun(tenant, runId)! as CrossCrewPactRun;
    metadata.taskLabels[taskId(runId)]!.territory = ['src/common'];
    metadata.taskLabels[taskId(runId)]!.contracts = ['API.v1'];
    store.putSharedRun(metadata);
  }
  const proposeInput = (requestId = 'pact-propose'): SharedPactProposeInput => ({
    ...envelope(requestId),
    contractVersion: '1.0',
    ...session,
    runId: newer,
    assignmentId: newerAssignment.assignmentId,
    processInstanceId: newerAssignment.processInstanceId,
    token: newerAssignment.token,
    expectedRevision: store.getCrewRevision(tenant, newer),
    targetRunId: older,
    proposal: {
      kind: 'partition',
      terms: {
        reason: 'Separate the shared schema work',
        partitions: [
          { runId: older, taskIds: [taskId(older)], territory: ['src/older'] },
          { runId: newer, taskIds: [taskId(newer)], territory: ['src/newer'] },
        ],
      },
    },
  });
  async function claimResponse(pact: CrossCrewPact, requestId = 'claim-pact-response') {
    const runId = pact.round === 1 ? pact.targetRunId : pact.proposerRunId;
    const invitation = store
      .getSharedRun(tenant, runId)!
      .coordination!.invitations.find(
        (row) =>
          row.kind === 'coordination' && row.state === 'active' && row.pactId === pact.pactId,
      )!;
    return (await service.execute('claim', tokens.contributor, {
      ...envelope(requestId),
      ...session,
      runId,
      kind: 'coordination',
      pactId: pact.pactId,
      expectedPactRound: pact.round,
      invitationMessageId: invitation.messageId,
      processInstanceId: requestId,
    })) as PactAssignment;
  }
  const respondInput = (
    pact: CrossCrewPact,
    assignment: PactAssignment,
    requestId = 'pact-respond',
  ): SharedPactRespondInput => ({
    ...envelope(requestId),
    contractVersion: '1.0',
    ...session,
    runId: assignment.runId,
    assignmentId: assignment.assignmentId,
    processInstanceId: assignment.processInstanceId,
    token: assignment.token,
    pactId: pact.pactId,
    ...(pact.round === 1
      ? { expectedState: 'proposed' as const, expectedRound: 1 as const }
      : { expectedState: 'countered' as const, expectedRound: 2 as const }),
    action: 'accept',
  });
  return {
    get store() {
      return store;
    },
    clock,
    get services() {
      return services;
    },
    taskId,
    proposeInput,
    claimResponse,
    respondInput,
    newerAssignment,
    get bus() {
      return services.bus;
    },
    config,
    get service() {
      return service;
    },
    restart,
    session,
    older,
    newer,
    input,
    olderAssignment,
    claim,
    claimInput,
    plan,
    async close() {
      await service.webhooks.stop();
      store.close();
    },
  };
}

/** In-memory remote storage exercises the real GitHub intent projector without a listener. */
export function installPactQuestionProjection(config: SharedConfiguration) {
  const comments: Array<GitHubComment & { issueNumber: number }> = [];
  const labels = new Map<number, string[]>();
  const originalGetIssue = config.github!.getIssue;
  const adapter: Pick<
    SharedGitHubAdapter,
    'getIssue' | 'comments' | 'getComment' | 'writeComment' | 'syncIssueLabels'
  > = {
    getIssue: async (scope, number) => ({
      ...(await originalGetIssue(scope, number)),
      labels: labels.get(number) ?? ['crew'],
    }),
    comments: async (_scope, number) => comments.filter((row) => row.issueNumber === number),
    getComment: async (_scope, id) => comments.find((row) => row.id === id)!,
    writeComment: async (_scope, number, body, id, authorize) => {
      authorize?.();
      const existing = comments.find((row) => row.id === id);
      if (existing) {
        existing.body = body;
        return existing;
      }
      const comment = {
        id: String(comments.length + 100),
        body,
        appCreator: true,
        issueNumber: number,
      };
      comments.push(comment);
      return comment;
    },
    syncIssueLabels: async (_scope, number, change, authorize) => {
      authorize();
      labels.set(number, [
        ...new Set([
          ...(labels.get(number) ?? ['crew']).filter((label) => !change.remove.includes(label)),
          ...change.add,
        ]),
      ]);
    },
  };
  Object.assign(config.github!, adapter);
  return { comments, labels };
}
