import { Value } from '@sinclair/typebox/value';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { sharedDefinition } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import { FakeClock } from '../../src/domain/clock';
import type { ProjectBlackboardSnapshot } from '../../src/domain/cross-crew';
import type {
  SharedConfiguration,
  SharedClaimInput,
  SharedRunRecord,
} from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import type { BlackboardRunSource } from '../../src/services/cross-crew';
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

async function harness(store: Store) {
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
  const services = buildServices(
    { ...loadConfig({ AUTH_MODE: 'local' }), listenerProfile: 'shared', shared: config },
    store,
    clock,
  );
  const service = services.shared!;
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
  async function plan(assignment: PlanningAssignment, namespace = 'Billing') {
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
      territory: ['src/' + namespace.toLowerCase()],
      contracts: [namespace],
      tasks: [
        {
          key: 'schema',
          title: namespace + ' schema task',
          description: 'Create the charge table',
          dependsOn: [],
          substantial: false,
          integration: true,
          role: 'worker',
          capabilities: [],
          reviewCapabilities: [],
          territory: ['src/' + namespace.toLowerCase() + '/schema.ts'],
          contracts: [namespace + '.recordCharge'],
        },
      ],
    });
  }
  function decision(runId: string, decisionClass: 'A' | 'B' | 'C', suffix: string = decisionClass) {
    store.insertTaskDecision({
      id: `${runId}:${suffix}`,
      tenantId: tenant,
      crewRunId: runId,
      taskId: null,
      decisionClass,
      question: 'Which ledger?',
      choice: 'Reuse ledger ' + suffix,
      rationale: 'Shared interface',
      alternativesRejected: ['New ledger'],
      decidedBy: 'planner',
      createdAt: clock.now().toISOString(),
    });
  }
  const older = await admit(30);
  const olderAssignment = await claim(claimInput(older, 'claim-older'));
  await plan(olderAssignment);
  for (const decisionClass of ['A', 'B', 'C'] as const) decision(older, decisionClass);
  clock.advanceMs(1000);
  const newer = await admit(31);
  const input = claimInput(newer);
  const blackboard = (requestId: string) =>
    service.execute('blackboard', tokens.contributor, {
      ...envelope(requestId),
      ...session,
      scopeId: 'scope',
      runId: newer,
    });
  return {
    store,
    clock,
    config,
    service,
    session,
    older,
    newer,
    input,
    olderAssignment,
    claim,
    claimInput,
    plan,
    decision,
    blackboard,
  };
}

describe.each(['memory', 'sqlite'] as const)('%s cross-crew planning assignments', (kind) => {
  let store: Store;
  let h: Awaited<ReturnType<typeof harness>>;
  beforeEach(async () => {
    store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
    h = await harness(store);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    store?.close();
  });

  it('includes persisted peer declarations and B/C decisions with public blackboard isolation', async () => {
    for (const [runId, tenantId, scopeId] of [
      ['foreign-scope', tenant, 'other-scope'],
      ['foreign-tenant', 'shared:foreign', 'scope'],
    ] as const) {
      if (!store.getTenant(tenantId))
        store.insertTenant({
          id: tenantId,
          name: tenantId,
          createdAt: h.clock.now().toISOString(),
        });
      store.insertCrewRun({ ...store.getCrewRun(tenant, h.older)!, id: runId, tenantId });
      store.putSharedRun({
        ...store.getSharedRun(tenant, h.older)!,
        runId,
        tenantId,
        scopeId,
        taskLabels: {},
        memberIdentities: [],
        coordination: undefined,
      });
    }
    const assignment = await h.claim(h.input);
    expect(assignment.projectBlackboard).toEqual(await h.blackboard('public'));
    expect(assignment.projectBlackboard.entries).toEqual([
      expect.objectContaining({
        runId: h.older,
        title: 'Billing schema',
        state: 'executing',
        territory: ['src/billing'],
        contracts: ['Billing'],
        tasks: [
          expect.objectContaining({
            taskId: store.listTasks(h.older)[0]!.id,
            title: 'Billing schema task',
            description: 'Create the charge table',
            territory: ['src/billing/schema.ts'],
            contracts: ['Billing.recordCharge'],
          }),
        ],
        decisions: [
          expect.objectContaining({ decisionClass: 'B', choice: 'Reuse ledger B' }),
          expect.objectContaining({ decisionClass: 'C', choice: 'Reuse ledger C' }),
        ],
      }),
    ]);
    const serialized = JSON.stringify(assignment.projectBlackboard);
    for (const privateValue of [
      h.newer,
      'foreign-scope',
      'foreign-tenant',
      'Private full issue context',
      'Reuse ledger A',
      h.olderAssignment.token,
      assignment.token,
      h.session.sessionId,
    ])
      expect(serialized).not.toContain(privateValue);
    expect(assignment).toMatchObject({
      kind: 'planning',
      planningAttempt: 0,
      designAuthorization: { receiptId: 'design', runId: h.newer, registryRevision: 1 },
    });
    expect(assignment.token).toHaveLength(43);
    expect(assignment).not.toHaveProperty('taskId');
    expect(assignment).not.toHaveProperty('decisions');
    const schema = sharedDefinition('PlanningAssignment');
    expect(conforms(schema, assignment)).toBe(true);
    expect(Value.Check(schema, assignment)).toBe(true);
    expect(conforms(schema, { ...assignment, projectBlackboard: undefined })).toBe(false);
  });

  it('keeps large persisted peer plans within the public snapshot bounds', async () => {
    const metadata = store.getSharedRun(tenant, h.older)!;
    const task = store.listTasks(h.older)[0]!;
    for (let index = 0; index < 30; index++) {
      const id = 'large-task-' + index;
      store.insertTask({ ...task, id, description: '🧾'.repeat(2000) });
      metadata.taskLabels[id] = {
        ...metadata.taskLabels[task.id]!,
        key: id,
        title: '界'.repeat(200),
      };
      h.decision(h.older, index % 2 ? 'B' : 'C', 'large-' + index);
    }
    store.putSharedRun(metadata);
    const assignment = await h.claim(h.input);
    const snapshot = assignment.projectBlackboard;
    expect(snapshot).toEqual(await h.blackboard('bounded-public'));
    expect(Buffer.byteLength(JSON.stringify(snapshot), 'utf8')).toBeLessThanOrEqual(16_384);
    const peer = snapshot.entries[0]!;
    expect(peer.runId).toBe(h.older);
    expect(peer.tasks.length).toBeGreaterThan(0);
    expect(peer.tasks.length).toBeLessThanOrEqual(20);
    expect(peer.decisions.length).toBeGreaterThan(0);
    expect(peer.decisions.length).toBeLessThanOrEqual(20);
    expect(peer.tasks.some((entry) => entry.description?.endsWith('…'))).toBe(true);
    expect(conforms(sharedDefinition('PlanningAssignment'), assignment)).toBe(true);
  });

  it.each([
    ['open', 24 * 60 * 60 * 1000 + 1, true],
    ['merged', 24 * 60 * 60 * 1000 + 1, false],
    ['closed', 24 * 60 * 60 * 1000 + 1, false],
    ['closed', 24 * 60 * 60 * 1000, true],
  ] as const)(
    'applies the terminal run cutoff to %s PRs updated %i ms ago',
    (status, ageMs, retained) => {
      const updatedAt = new Date(h.clock.now().getTime() - ageMs).toISOString();
      const metadata = store.getSharedRun(tenant, h.older)!;
      store.updateCrewRun({ ...store.getCrewRun(tenant, h.older)!, state: 'done', updatedAt });
      store.putSharedRun({
        ...metadata,
        stage: 'delivered',
        deliveryPr: {
          runId: h.older,
          prNumber: 42,
          prUrl: 'https://example.test/pull/42',
          headBranch: 'postbox/' + h.older,
          headSha: 'b'.repeat(40),
          baseBranch: 'main',
          updatedAt,
          ...(status === 'merged' ? { mergedAt: updatedAt, mergeCommitSha: 'c'.repeat(40) } : {}),
          ...(status === 'closed' ? { closedAt: updatedAt } : {}),
        },
      });
      const planning = h.service as unknown as {
        crossCrewRunSources(
          scopeId: string,
          inheritTaskDeclarations?: boolean,
          includeRunIds?: ReadonlySet<string>,
        ): BlackboardRunSource[];
      };
      const sourceIds = () => planning.crossCrewRunSources('scope').map(({ runId }) => runId);
      expect(sourceIds().includes(h.older)).toBe(retained);

      if (status !== 'open' && !retained) {
        expect(
          planning
            .crossCrewRunSources('scope', false, new Set([h.older]))
            .map(({ runId }) => runId),
        ).toContain(h.older);
        const dependency = {
          depId: 'old-upstream',
          tenantId: tenant,
          scopeId: 'scope',
          dependentRunId: h.newer,
          upstreamRunId: h.older,
          gitMode: 'wait_only' as const,
          state: 'waiting' as const,
          createdAt: updatedAt,
          updatedAt,
        };
        store.putCrossCrewDependency(dependency);
        expect(sourceIds()).toContain(h.older);
        store.putCrossCrewDependency({ ...dependency, state: 'cancelled' });
        expect(sourceIds()).not.toContain(h.older);
      }
    },
  );

  it('replays the original snapshot after peer changes without reading peers again', async () => {
    const assignment = await h.claim(h.input);
    expect(assignment.projectBlackboard).toBeDefined();
    h.clock.advanceMs(1000);
    h.decision(h.older, 'C', 'later');
    store.updateCrewRun({ ...store.getCrewRun(tenant, h.older)!, brief: 'Updated peer title' });
    expect(await h.blackboard('updated-public')).not.toEqual(assignment.projectBlackboard);
    const sources = vi.spyOn(store, 'listTaskDecisions').mockImplementation(() => {
      throw new Error('replay must not rebuild the snapshot');
    });
    expect(await h.claim(h.input)).toEqual(assignment);
    expect(sources).not.toHaveBeenCalled();
    expect(store.getSharedRun(tenant, h.newer)!.coordination!.assignments).toHaveLength(1);
  });

  it('builds a fresh snapshot when recovering a planner with an existing task graph', async () => {
    const original = await h.claim(h.input);
    expect(original.projectBlackboard).toBeDefined();
    await h.plan(original, 'Consumer');
    h.decision(h.newer, 'C', 'local');
    h.clock.advanceMs(1000);
    h.decision(h.older, 'C', 'replanning');
    await h.service.execute('recover', tokens.operator, {
      ...envelope('recover-planner'),
      runId: h.newer,
      assignmentId: original.assignmentId,
      expectedRevision: store.getCrewRevision(tenant, h.newer),
      expectedLeaseRevision: original.leaseRevision,
      proofKind: 'verified_stop',
      proofEvidenceDigest: hash('planner process stopped'),
      note: 'Fixture planner stopped',
    });
    const input = h.claimInput(h.newer, 'replan');
    const replanning = await h.claim(input);
    expect(replanning).toMatchObject({
      planningAttempt: 1,
      decisions: [expect.objectContaining({ choice: 'Reuse ledger local' })],
      projectBlackboard: {
        entries: [
          expect.objectContaining({
            runId: h.older,
            decisions: expect.arrayContaining([
              expect.objectContaining({ choice: 'Reuse ledger replanning' }),
            ]),
          }),
        ],
      },
    });
    expect(replanning.projectBlackboard).toEqual(await h.blackboard('replanning-public'));
    expect(replanning.projectBlackboard).not.toEqual(original.projectBlackboard);
    expect(store.getSharedRun(tenant, h.newer)!.planningState).toBe('planned');
    expect(await h.claim(input)).toEqual(replanning);
    await expect(h.claim(h.input)).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
  });

  it('rolls back the claim if snapshot assembly fails and permits a clean retry', async () => {
    const before = store.getSharedRun(tenant, h.newer);
    const decisions = store.listTaskDecisions.bind(store);
    const read = vi.spyOn(store, 'listTaskDecisions').mockImplementation((owner, runId, taskId) => {
      if (runId === h.older) throw new Error('peer snapshot read failed');
      return decisions(owner, runId, taskId);
    });
    await expect(h.claim(h.input)).rejects.toThrow('peer snapshot read failed');
    expect(store.getSharedRun(tenant, h.newer)).toEqual(before);
    expect(store.listCrewMembers(h.newer)).toEqual([]);
    expect(
      store.getSharedRequest(tenant, 'contributor', 'claim', h.input.requestId),
    ).toBeUndefined();
    read.mockRestore();
    const assignment = await h.claim(h.input);
    expect(assignment.projectBlackboard.entries.map((entry) => entry.runId)).toEqual([h.older]);
    expect(await h.claim(h.input)).toEqual(assignment);
  });

  it('revalidates planning authority before returning a cached snapshot and token', async () => {
    await expect(h.claim({ ...h.input, expectedPlanningAttempt: 1 })).rejects.toMatchObject({
      code: 'STALE_ASSIGNMENT',
    });
    const assignment = await h.claim(h.input);
    expect(assignment.projectBlackboard).toBeDefined();
    const design = h.config.acceptedDesigns![0]!;
    design.enabled = false;
    await expect(h.claim(h.input)).rejects.toMatchObject({ code: 'DESIGN_NOT_ACCEPTED' });
    design.enabled = true;
    const grant = store.getSharedGrant(tenant, 'scope', 'pool-a')!;
    store.putSharedGrant({ ...grant, enabled: false });
    await expect(h.claim(h.input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    store.putSharedGrant(grant);
    const metadata = store.getSharedRun(tenant, h.newer)!;
    metadata.coordination!.assignments[0]!.state = 'fenced';
    store.putSharedRun(metadata);
    await expect(h.claim(h.input)).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
  });

  it('preserves work claims and replay without assembling a project blackboard', async () => {
    const metadata: SharedRunRecord = store.getSharedRun(tenant, h.older)!;
    const invitation = metadata.coordination!.invitations.find(
      (row) => row.kind === 'work' && row.state === 'active',
    )!;
    const input = {
      ...envelope('claim-work'),
      ...h.session,
      runId: h.older,
      kind: 'work',
      taskId: invitation.taskId,
      invitationMessageId: invitation.messageId,
      expectedAttempt: invitation.attempt,
      processInstanceId: 'worker',
    };
    const decisions = store.listTaskDecisions.bind(store);
    vi.spyOn(store, 'listTaskDecisions').mockImplementation((owner, runId, taskId) => {
      if (runId !== h.older) throw new Error('work claim must not read peer decisions');
      return decisions(owner, runId, taskId);
    });
    const assignment = await h.service.execute('claim', tokens.contributor, input);
    expect(assignment).toMatchObject({ kind: 'work', taskId: invitation.taskId });
    expect(assignment).not.toHaveProperty('projectBlackboard');
    expect(conforms(sharedDefinition('ExecutionAssignment'), assignment)).toBe(true);
    expect(await h.service.execute('claim', tokens.contributor, input)).toEqual(assignment);
    expect(store.getTask(tenant, invitation.taskId!)!.state).toBe('claimed');
  });
});
