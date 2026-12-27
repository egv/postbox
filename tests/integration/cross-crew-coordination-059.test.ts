import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { poolInviteContract } from '../../src/contracts/runner-pool';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { loadConfig } from '../../src/config/config';
import { sharedDefinition, parseSharedInput } from '../../src/contracts/shared';
import { conforms } from '../../src/contracts/validation';
import { FakeClock } from '../../src/domain/clock';
import type { CrossCrewPact, ProjectBlackboardSnapshot } from '../../src/domain/cross-crew';
import type {
  SharedConfiguration,
  SharedClaimInput,
  SharedRunRecord,
  SharedCredential,
  SharedOperation,
  SharedInvitationRecord,
} from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import type { CrossCrewPacts } from '../../src/services/cross-crew-pacts';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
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
  let service = services.shared!;
  const restart = (nextStore = store) => {
    store = nextStore;
    service = buildServices(
      { ...loadConfig({ AUTH_MODE: 'local' }), listenerProfile: 'shared', shared: config },
      store,
      clock,
    ).shared!;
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
  async function plan(assignment: PlanningAssignment, negotiate = false) {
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
      territory: ['src/common', 'src/independent/' + assignment.runId],
      contracts: ['API.v1'],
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
          territory: ['src/common'],
          contracts: ['API.v1'],
          ...(negotiate
            ? {
                peerRelations: [
                  { kind: 'partition', targetRunId: older, territory: ['src/newer'] },
                ],
              }
            : {}),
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
    bus: services.bus,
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
    decision,
    blackboard,
  };
}

interface CoordinationFacade {
  crossCrewRuntime: { pacts: CrossCrewPacts };
  boundRun(credential: SharedCredential, runId: string): SharedRunContext;
  refreshReady(
    credential: SharedCredential,
    context: SharedRunContext,
    correlationId: string,
    operation: SharedOperation,
  ): void;
}

type CoordinationAssignment = {
  assignmentId: string;
  kind: 'coordination';
  runId: string;
  pactId: string;
  pactRound: 1 | 2;
  pact: CrossCrewPact;
  projectBlackboard: ProjectBlackboardSnapshot;
  token: string;
  processInstanceId: string;
  leaseRevision: number;
};

describe.each(['memory', 'sqlite'] as const)('%s cross-crew coordination scheduling', (kind) => {
  let store: Store;
  let directory: string;
  let h: Awaited<ReturnType<typeof harness>>;
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'postbox-coordination-059-'));
    store = kind === 'memory' ? new MemoryStore() : new SqliteStore(join(directory, 'db'));
    h = await harness(store);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const internal = () => h.service as unknown as CoordinationFacade;
  const metadata = (runId: string) => store.getSharedRun(tenant, runId)!;
  const taskId = (runId: string, key: string) =>
    Object.entries(metadata(runId).taskLabels).find(([, label]) => label.key === key)![0];
  const invites = (runId: string) => metadata(runId).coordination!.invitations;
  const pact = () => store.listCrossCrewPacts(tenant, 'scope')[0]!;
  const coordinationInvite = (runId: string) =>
    invites(runId).find((row) => row.kind === 'coordination' && row.state === 'active')!;
  const inbox = () =>
    h.service.execute('inbox', tokens.contributor, {
      contractVersion: '1.0',
      correlationId: 'coordination-inbox',
      scopeId: 'scope',
      ...h.session,
      role: 'planner',
      waitMs: 0,
      limit: 100,
    }) as Promise<{ deliveries: Array<Record<string, unknown>> }>;
  const propose = async () => {
    const assignment = await h.claim(h.input);
    await h.plan(assignment, true);
    return assignment;
  };
  const refresh = (runId: string) =>
    store.transaction(() => {
      const context = internal().boundRun(h.config.credentials[1]!, runId);
      internal().refreshReady(
        h.config.credentials[1]!,
        context,
        'refresh-coordination',
        'reconcile',
      );
      store.putSharedRun(context.metadata);
    });
  const claimCoordination = (
    runId: string,
    invitation: SharedInvitationRecord,
    requestId = 'coordinate',
  ) =>
    h.service.execute('claim', tokens.contributor, {
      ...envelope(requestId),
      ...h.session,
      runId,
      kind: 'coordination',
      pactId: pact().pactId,
      expectedPactRound: pact().round,
      invitationMessageId: invitation.messageId,
      processInstanceId: requestId,
    }) as Promise<CoordinationAssignment>;
  const respond = (action: 'accept' | 'counter') => {
    const record = pact();
    return internal().crossCrewRuntime.pacts.respond({
      scopeId: 'scope',
      runId: record.round === 1 ? h.older : h.newer,
      pactId: record.pactId,
      expectedState: record.state as 'proposed' | 'countered',
      expectedRound: record.round,
      ...(action === 'accept'
        ? { action }
        : {
            action,
            proposal: {
              kind: 'shared_contract',
              terms: { reason: 'One versioned API', contracts: ['API.v2'] },
            },
          }),
    } as Parameters<CrossCrewPacts['respond']>[0]);
  };

  it('persists the overlap hold before readiness and leaves unrelated tasks available', async () => {
    await propose();
    const overlap = taskId(h.newer, 'schema');
    expect(pact()).toMatchObject({
      state: 'proposed',
      round: 1,
      proposerRunId: h.newer,
      targetRunId: h.older,
    });
    expect(metadata(h.newer)).toMatchObject({
      pactHolds: { [pact().pactId]: [overlap] },
      waitReason: 'waiting_on_peer_pact',
      ownerNeeded: false,
    });
    expect(store.getTask(tenant, overlap)?.state).toBe('blocked');
    expect(store.getTask(tenant, taskId(h.newer, 'independent'))?.state).toBe('ready');
    expect(
      invites(h.newer)
        .filter((row) => row.kind === 'work' && row.state === 'active')
        .map((row) => row.taskId),
    ).toEqual([taskId(h.newer, 'independent')]);
    refresh(h.newer);
    expect(store.getTask(tenant, overlap)?.state).toBe('blocked');
    expect(metadata(h.newer).waitReason).toBe('waiting_on_peer_pact');
  });

  it('publishes the current proposal to the responding Planner and exposes a scoped assignment', async () => {
    await propose();
    const invitation = coordinationInvite(h.older);
    expect(invitation).toMatchObject({
      kind: 'coordination',
      pactId: pact().pactId,
      pactRound: 1,
      mailboxActorId: metadata(h.older).coordination!.coordinatorActorId,
    });
    expect(coordinationInvite(h.newer)).toBeUndefined();
    expect(store.getMessage(tenant, invitation.messageId)?.body).toMatchObject({
      runId: h.older,
      pactId: pact().pactId,
      pactRound: 1,
    });
    expect((await inbox()).deliveries).toContainEqual(
      expect.objectContaining({
        messageId: invitation.messageId,
        kind: 'coordination_request',
        runId: h.older,
        pactId: pact().pactId,
        pactRound: 1,
      }),
    );
    const assignment = await claimCoordination(h.older, invitation);
    expect(assignment).toMatchObject({
      kind: 'coordination',
      runId: h.older,
      pactId: pact().pactId,
      pactRound: 1,
      pact: pact(),
    });
    expect(assignment.projectBlackboard.entries.map((entry) => entry.runId)).toEqual([h.newer]);
    expect(Buffer.byteLength(JSON.stringify(assignment.projectBlackboard))).toBeLessThanOrEqual(
      16384,
    );
    expect(JSON.stringify(assignment.projectBlackboard)).not.toContain(
      'Private full issue context',
    );
    expect(conforms(sharedDefinition('CoordinationAssignment'), assignment)).toBe(true);
    const status = await h.service.execute('status', tokens.contributor, {
      contractVersion: '1.0',
      correlationId: 'status-coordination',
      runId: h.older,
      ...h.session,
    });
    expect(status).toMatchObject({
      leases: expect.arrayContaining([
        expect.objectContaining({
          kind: 'coordination',
          assignmentId: assignment.assignmentId,
          pactId: pact().pactId,
          pactRound: 1,
        }),
      ]),
    });
  });

  it('routes a counter to the proposer and retires only affected unclaimed work invitations', async () => {
    await propose();
    const old = coordinationInvite(h.older);
    const oldOverlap = invites(h.older).find(
      (row) => row.kind === 'work' && row.taskId === taskId(h.older, 'schema'),
    )!;
    const independent = invites(h.older).find(
      (row) => row.kind === 'work' && row.taskId === taskId(h.older, 'independent'),
    )!;
    respond('counter');
    expect(pact()).toMatchObject({ state: 'countered', round: 2 });
    expect(invites(h.older).find((row) => row.messageId === old.messageId)?.state).toBe('retired');
    expect(invites(h.older).find((row) => row.messageId === oldOverlap.messageId)?.state).toBe(
      'retired',
    );
    expect(invites(h.older).find((row) => row.messageId === independent.messageId)?.state).toBe(
      'active',
    );
    expect(
      store.getDeliveryForMessageAndRecipient(
        tenant,
        oldOverlap.messageId,
        oldOverlap.mailboxActorId,
      )?.state,
    ).toBe('aged_out');
    const invitation = coordinationInvite(h.newer);
    expect(invitation).toMatchObject({
      pactId: pact().pactId,
      pactRound: 2,
      mailboxActorId: metadata(h.newer).coordination!.coordinatorActorId,
    });
    expect(store.getMessage(tenant, invitation.messageId)?.body).toMatchObject({
      runId: h.newer,
      pactId: pact().pactId,
      pactRound: 2,
    });
    expect((await inbox()).deliveries).toContainEqual(
      expect.objectContaining({
        messageId: invitation.messageId,
        kind: 'coordination_request',
        runId: h.newer,
        pactId: pact().pactId,
        pactRound: 2,
      }),
    );
    expect((await inbox()).deliveries.some((row) => row.messageId === old.messageId)).toBe(false);
    await expect(
      h.service.execute('inbox_ack', tokens.contributor, {
        ...envelope('ack-unclaimed-round'),
        scopeId: 'scope',
        ...h.session,
        role: 'planner',
        messageIds: [old.messageId],
      }),
    ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
    expect(store.getTask(tenant, taskId(h.older, 'schema'))?.state).toBe('blocked');
    expect(store.getTask(tenant, taskId(h.older, 'independent'))?.state).toBe('ready');
  });

  it('rejects stale invitation claims and replayed claims after the pact advances', async () => {
    await propose();
    const invitation = coordinationInvite(h.older);
    await claimCoordination(h.older, invitation);
    respond('counter');
    await expect(claimCoordination(h.older, invitation, 'stale-invitation')).rejects.toMatchObject({
      code: 'STALE_ASSIGNMENT',
    });
    await expect(
      h.service.execute('claim', tokens.contributor, {
        ...envelope('coordinate'),
        ...h.session,
        runId: h.older,
        kind: 'coordination',
        pactId: pact().pactId,
        expectedPactRound: 1,
        invitationMessageId: invitation.messageId,
        processInstanceId: 'coordinate',
      }),
    ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
  });

  it('reconstructs pending pact holds after service restart even without the cached hold map', async () => {
    await propose();
    const before = metadata(h.newer) as SharedRunRecord & { pactHolds?: Record<string, string[]> };
    delete before.pactHolds;
    store.putSharedRun(before);
    if (kind === 'sqlite') {
      store.close();
      store = new SqliteStore(join(directory, 'db'));
    }
    h.restart(store);
    refresh(h.newer);
    expect(store.getTask(tenant, taskId(h.newer, 'schema'))?.state).toBe('blocked');
    expect(store.getTask(tenant, taskId(h.newer, 'independent'))?.state).toBe('ready');
    expect(
      invites(h.newer)
        .filter((row) => row.kind === 'work' && row.state === 'active')
        .map((row) => row.taskId),
    ).toEqual([taskId(h.newer, 'independent')]);
    expect(metadata(h.newer)).toMatchObject({
      waitReason: 'waiting_on_peer_pact',
      ownerNeeded: false,
    });
  });

  it('refreshes readiness after agreement without dropping an independent peer dependency', async () => {
    await propose();
    const overlap = taskId(h.newer, 'schema');
    const now = h.clock.now().toISOString();
    store.putCrossCrewDependency({
      depId: 'other-blocker',
      tenantId: tenant,
      scopeId: 'scope',
      dependentRunId: h.newer,
      dependentTaskId: overlap,
      upstreamRunId: h.older,
      gitMode: 'wait_only',
      state: 'waiting',
      createdAt: now,
      updatedAt: now,
    });
    respond('accept');
    expect(pact().state).toBe('accepted');
    expect(store.getTask(tenant, overlap)?.state).toBe('blocked');
    expect(store.getTask(tenant, taskId(h.newer, 'independent'))?.state).toBe('ready');
    expect(
      invites(h.newer).some(
        (row) => row.kind === 'work' && row.state === 'active' && row.taskId === overlap,
      ),
    ).toBe(false);
    store.updateCrewRun({ ...store.getCrewRun(tenant, h.older)!, state: 'done' });
    refresh(h.newer);
    expect(store.getTask(tenant, overlap)?.state).toBe('ready');
    expect(
      invites(h.newer).some(
        (row) => row.kind === 'work' && row.state === 'active' && row.taskId === overlap,
      ),
    ).toBe(true);
    expect(metadata(h.newer).waitReason).toBe('none');
  });

  it('preserves task questions and owner-needed status when a pact resolves', async () => {
    await propose();
    const run = metadata(h.newer);
    const overlap = taskId(h.newer, 'schema');
    run.questions = [
      {
        questionId: 'owner-question',
        runId: h.newer,
        taskId: overlap,
        githubIssueNumber: 31,
        question: 'Which product rule applies?',
        reasonCategory: 'user_behavior_scope',
        impactedBoundary: 'User-visible behavior',
        askedAt: h.clock.now().toISOString(),
        status: 'open',
      },
    ];
    run.ownerNeeded = true;
    run.waitReason = 'waiting_on_github_author';
    store.putSharedRun(run);
    respond('accept');
    expect(store.getTask(tenant, overlap)?.state).toBe('blocked');
    expect(metadata(h.newer)).toMatchObject({
      ownerNeeded: true,
      waitReason: 'waiting_on_github_author',
      questions: [{ status: 'open' }],
    });
    expect(
      invites(h.newer).some(
        (row) => row.kind === 'work' && row.state === 'active' && row.taskId === overlap,
      ),
    ).toBe(false);
  });

  const parkAndLimit = async () => {
    const newer = metadata(h.newer);
    for (const assignment of newer.coordination!.assignments) assignment.state = 'completed';
    store.putSharedRun(newer);
    const old = h.olderAssignment;
    await h.service.execute('lease_renew', tokens.contributor, {
      ...envelope('park-planner'),
      ...h.session,
      runId: h.older,
      assignmentId: old.assignmentId,
      token: old.token,
      processInstanceId: old.processInstanceId,
      kind: 'planning',
      planningAttempt: old.planningAttempt,
      expectedLeaseRevision: 0,
      renewSequence: 1,
      progressSequence: 0,
      processState: 'waiting',
    });
    const planner = metadata(h.older).coordination!.assignments.find(
      (row) => row.assignmentId === old.assignmentId,
    )!;
    const grant = store.getSharedGrant(tenant, 'scope', 'pool-a')!;
    store.putSharedGrant({
      ...grant,
      maxConcurrent: 1,
      workspaces: grant.workspaces.filter((row) => row.id === planner.workspaceId),
    });
    store.putSharedSession({
      ...store.getSharedSession(tenant, h.session.sessionId)!,
      maxConcurrent: 1,
      workspaceIds: [planner.workspaceId],
    });
    store.putSharedScope({ ...store.getSharedScope(tenant, 'scope')!, maxConcurrent: 1 });
    h.config.credentials[1]!.maxConcurrent = 1;
    return planner;
  };

  it('admits coordination beside a parked Planner at capacity without fencing its planning lease', async () => {
    await propose();
    const planner = await parkAndLimit();
    const planningInvitation = invites(h.older).find((row) => row.kind === 'planning')!;
    const assignment = await claimCoordination(h.older, coordinationInvite(h.older));
    expect(
      metadata(h.older).coordination!.assignments.find(
        (row) => row.assignmentId === planner.assignmentId,
      ),
    ).toEqual(planner);
    expect(invites(h.older).find((row) => row.messageId === planningInvitation.messageId)).toEqual(
      planningInvitation,
    );
    expect(
      metadata(h.older).coordination!.assignments.find(
        (row) => row.assignmentId === assignment.assignmentId,
      ),
    ).toMatchObject({ workspaceId: planner.workspaceId, state: 'active' });
    expect(
      await h.service.execute('lease_renew', tokens.contributor, {
        ...envelope('renew-coordination'),
        ...h.session,
        runId: h.older,
        assignmentId: assignment.assignmentId,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        kind: 'coordination',
        pactId: assignment.pactId,
        pactRound: assignment.pactRound,
        expectedLeaseRevision: 0,
        renewSequence: 1,
        progressSequence: 0,
        processState: 'running',
      }),
    ).toMatchObject({ kind: 'coordination', state: 'active' });
    respond('accept');
    const change = (await h.service.execute('change_request', tokens.contributor, {
      ...envelope('later-planning-wake'),
      runId: h.older,
      blocker: {
        classification: 'in_scope_prerequisite',
        reason: 'Follow-up prerequisite',
        affectedTaskIds: [taskId(h.older, 'independent')],
        evidenceDigest: hash('prerequisite'),
      },
    })) as { requestId: string };
    expect((await inbox()).deliveries).toContainEqual(
      expect.objectContaining({
        kind: 'change_request',
        runId: h.older,
        changeRequestId: change.requestId,
        planningAttempt: planner.planningAttempt,
      }),
    );
    expect(
      metadata(h.older).coordination!.assignments.find(
        (row) => row.assignmentId === planner.assignmentId,
      )?.state,
    ).toBe('active');
    expect(
      await h.service.execute('lease_renew', tokens.contributor, {
        ...envelope('wake-planner'),
        ...h.session,
        runId: h.older,
        assignmentId: planner.assignmentId,
        token: h.olderAssignment.token,
        processInstanceId: planner.processInstanceId,
        kind: 'planning',
        planningAttempt: planner.planningAttempt,
        expectedLeaseRevision: planner.leaseRevision,
        renewSequence: 2,
        progressSequence: 1,
        progressDigest: hash('planner resumed'),
        processState: 'running',
      }),
    ).toMatchObject({ kind: 'planning', state: 'active' });
  });

  it.each(['work', 'review', 'qa'] as const)(
    'never displaces an active %s lease to admit coordination',
    async (activeKind) => {
      await propose();
      const planner = await parkAndLimit();
      const before = metadata(h.older);
      const active = {
        ...planner,
        assignmentId: 'active-' + activeKind,
        kind: activeKind,
        taskId: taskId(h.older, 'independent'),
        attempt: 0,
        processInstanceId: 'active-process',
        workspaceId: 'worker',
      };
      before.coordination!.assignments.push(active);
      store.putSharedRun(before);
      await expect(claimCoordination(h.older, coordinationInvite(h.older))).rejects.toMatchObject({
        code: 'CAPACITY_EXCEEDED',
      });
      expect(
        metadata(h.older).coordination!.assignments.find(
          (row) => row.assignmentId === active.assignmentId,
        ),
      ).toEqual(active);
      expect(
        metadata(h.older).coordination!.assignments.find(
          (row) => row.assignmentId === planner.assignmentId,
        ),
      ).toEqual(planner);
      expect(coordinationInvite(h.older).state).toBe('active');
    },
  );

  it('binds coordination charter and quota authority to the current pact and round', async () => {
    await propose();
    const planner = await parkAndLimit();
    const assignment = await claimCoordination(h.older, coordinationInvite(h.older));
    const pool = new PoolInvitesService({
      store,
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
      pactId: assignment.pactId,
      pactRound: assignment.pactRound,
    };
    expect(conforms(poolInviteContract.runCharter.inputSchema, authority)).toBe(true);
    expect(pool.runCharter(tokens.contributor, authority)).toEqual({
      runId: h.older,
      charter: null,
    });
    expect(() => pool.runCharter(tokens.contributor, { ...authority, pactRound: 2 })).toThrow(
      expect.objectContaining({ code: 'STALE_ASSIGNMENT' }),
    );
    expect(() =>
      pool.runCharter(tokens.contributor, {
        ...authority,
        taskId: taskId(h.older, 'schema'),
        attempt: 0,
      }),
    ).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    store.putSharedSession({
      ...store.getSharedSession(tenant, h.session.sessionId)!,
      provider: 'codex',
    });
    const release = pool.releaseQuota(tokens.contributor, {
      ...authority,
      provider: 'codex',
      resetsAt: '2026-12-20T13:00:00.000Z',
    });
    expect(release).toMatchObject({
      assignmentId: assignment.assignmentId,
      pactId: assignment.pactId,
      pactRound: 1,
      retryCost: 0,
    });
    expect(conforms(poolInviteContract.quotaRelease.outputSchema, release)).toBe(true);
    expect(metadata(h.older).planningState).toBe('planned');
    expect(
      metadata(h.older).coordination!.assignments.find(
        (row) => row.assignmentId === planner.assignmentId,
      ),
    ).toEqual(planner);
    expect(coordinationInvite(h.older)).toMatchObject({ pactId: assignment.pactId, pactRound: 1 });
    expect(store.getMessage(tenant, coordinationInvite(h.older).messageId)?.body).toMatchObject({
      kind: 'coordination_request',
      pactId: assignment.pactId,
      pactRound: 1,
    });
    expect(pact().state).toBe('proposed');
    expect(() => pool.runCharter(tokens.contributor, authority)).toThrow(
      expect.objectContaining({ code: 'STALE_ASSIGNMENT' }),
    );
  });

  it.each([
    ['proposer', 'proposed'],
    ['responder', 'proposed'],
    ['proposer', 'countered'],
    ['responder', 'countered'],
  ] as const)(
    'allows an unrelated amendment by the %s while the pact is %s',
    async (participant, state) => {
      const newerAssignment = await propose();
      if (state === 'countered') respond('counter');
      const assignment = participant === 'proposer' ? newerAssignment : h.olderAssignment;
      const runId = assignment.runId;
      const before = pact();
      const beforeInvitations = [h.older, h.newer].flatMap((id) =>
        invites(id).filter((row) => row.kind === 'coordination'),
      );
      const change = (await h.service.execute('change_request', tokens.contributor, {
        ...envelope('request-independent-amendment'),
        runId,
        blocker: {
          classification: 'in_scope_prerequisite',
          reason: 'Independent task needs a local prerequisite',
          affectedTaskIds: [taskId(runId, 'independent')],
          evidenceDigest: hash('independent prerequisite'),
        },
      })) as { requestId: string };
      await h.service.execute('change_amend', tokens.contributor, {
        ...envelope('amend-independent'),
        ...h.session,
        runId,
        assignmentId: assignment.assignmentId,
        token: assignment.token,
        processInstanceId: assignment.processInstanceId,
        planningAttempt: assignment.planningAttempt,
        expectedRevision: store.getCrewRevision(tenant, runId),
        designManifestDigest: hash('accepted design'),
        designReviewReceiptId: 'design',
        expectedDesignRegistryRevision: 1,
        changeRequestId: change.requestId,
        newTasks: [
          {
            key: 'independent-prerequisite',
            title: 'Independent prerequisite',
            description: 'Prepare independent local work',
            dependsOn: [],
            substantial: false,
            integration: false,
            role: 'worker',
            capabilities: [],
            reviewCapabilities: [],
            territory: ['src/prerequisite/' + runId],
            contracts: [],
          },
        ],
        addDependencies: [
          { taskId: taskId(runId, 'independent'), dependsOn: ['independent-prerequisite'] },
        ],
      });
      expect(pact()).toEqual(before);
      expect(
        [h.older, h.newer].flatMap((id) =>
          invites(id).filter((row) => row.kind === 'coordination'),
        ),
      ).toEqual(beforeInvitations);
      expect(store.getTask(tenant, taskId(runId, 'independent-prerequisite'))?.state).toBe('ready');
      expect(store.getTask(tenant, taskId(runId, 'independent'))?.dependsOn).toContain(
        taskId(runId, 'independent-prerequisite'),
      );
      expect(store.getTask(tenant, taskId(h.newer, 'schema'))?.state).toBe('blocked');
      if (state === 'countered')
        expect(store.getTask(tenant, taskId(h.older, 'schema'))?.state).toBe('blocked');
    },
  );

  it.each([
    ['accept', 1],
    ['counter', 1],
    ['accept', 2],
  ] as const)(
    'acknowledges the winning coordination round after %s in round %s',
    async (action, round) => {
      await propose();
      if (round === 2) respond('counter');
      const runId = round === 1 ? h.older : h.newer;
      const invitation = coordinationInvite(runId);
      const assignment = await claimCoordination(runId, invitation);
      const record = metadata(runId).coordination!.assignments.find(
        (row) => row.assignmentId === assignment.assignmentId,
      )!;
      const messageIds = [invitation.messageId, record.confirmationMessageId!];
      const acknowledgement = {
        ...envelope('ack-coordination-round'),
        scopeId: 'scope',
        ...h.session,
        role: 'planner',
        messageIds,
      };
      await expect(
        h.service.execute('inbox_ack', tokens.contributor, acknowledgement),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      respond(action);
      const other = (await h.service.execute('host_register', tokens.contributor, {
        ...registerInput('other-planner-host'),
        hostId: 'other-host',
        agentId: 'other-agent',
        bootId: 'other-boot',
      })) as { sessionId: string; generation: number };
      await expect(
        h.service.execute('inbox_ack', tokens.contributor, {
          ...acknowledgement,
          ...envelope('ack-other-session'),
          sessionId: other.sessionId,
          generation: other.generation,
        }),
      ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
      await expect(
        h.service.execute('inbox_ack', tokens.contributor, {
          ...acknowledgement,
          ...envelope('ack-stale-generation'),
          generation: h.session.generation + 1,
        }),
      ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
      expect(await h.service.execute('inbox_ack', tokens.contributor, acknowledgement)).toEqual({
        acknowledged: messageIds,
      });
      expect(await h.service.execute('inbox_ack', tokens.contributor, acknowledgement)).toEqual({
        acknowledged: messageIds,
      });
      for (const [messageId, actorId] of [
        [invitation.messageId, invitation.mailboxActorId],
        [record.confirmationMessageId!, record.memberId],
      ])
        expect(store.getDeliveryForMessageAndRecipient(tenant, messageId!, actorId!)?.state).toBe(
          'acknowledged',
        );
      await expect(
        claimCoordination(runId, invitation, 'claim-completed-round'),
      ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
    },
  );

  it('rejects coordination recovery into a pool outside Planner authority before pinning the replacement', async () => {
    await propose();
    const assignment = await claimCoordination(h.older, coordinationInvite(h.older));
    const record = metadata(h.older).coordination!.assignments.find(
      (row) => row.assignmentId === assignment.assignmentId,
    )!;
    const grant = store.getSharedGrant(tenant, 'scope', 'pool-a')!;
    store.putSharedGrant({
      ...grant,
      poolId: 'pool-b',
      ownerUserId: 'outside-planner',
      roles: ['planner'],
      workspaces: [{ ...workspace, id: 'outside-planner-workspace' }],
    });
    const before = metadata(h.older);
    const recovery = {
      ...envelope('recover-coordination'),
      runId: h.older,
      assignmentId: assignment.assignmentId,
      expectedRevision: store.getCrewRevision(tenant, h.older),
      expectedLeaseRevision: record.leaseRevision,
      proofKind: 'isolated_workspace',
      replacementWorkspaceId: 'outside-planner-workspace',
      proofEvidenceDigest: hash('operator verified workspace isolation'),
      note: 'Recover the coordinating participant',
    };
    await expect(h.service.execute('recover', tokens.operator, recovery)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(metadata(h.older)).toEqual(before);
    await h.service.execute('recover', tokens.operator, {
      ...recovery,
      ...envelope('recover-authorized-coordination'),
      proofKind: 'verified_stop',
      replacementWorkspaceId: record.workspaceId,
    });
    expect(metadata(h.older).coordination!.replacementWorkspaces?.['coordination:control']).toBe(
      record.workspaceId,
    );
    const next = await claimCoordination(
      h.older,
      coordinationInvite(h.older),
      'claim-recovered-coordination',
    );
    expect(next).toMatchObject({
      kind: 'coordination',
      pactId: assignment.pactId,
      pactRound: assignment.pactRound,
    });
    expect(
      metadata(h.older).coordination!.assignments.find(
        (row) => row.assignmentId === next.assignmentId,
      )?.workspaceId,
    ).toBe(record.workspaceId);
    respond('accept');
    await expect(
      h.service.execute('inbox_ack', tokens.contributor, {
        ...envelope('ack-fenced-coordination'),
        scopeId: 'scope',
        ...h.session,
        role: 'planner',
        messageIds: [record.invitationMessageId],
      }),
    ).rejects.toMatchObject({ code: 'STALE_ASSIGNMENT' });
  });

  it('keeps coordination claims and lease identities distinct from task and planning attempts', async () => {
    await propose();
    const invitation = coordinationInvite(h.older);
    const claim = {
      ...envelope('coordination-contract'),
      ...h.session,
      runId: h.older,
      kind: 'coordination',
      pactId: pact().pactId,
      expectedPactRound: 1,
      invitationMessageId: invitation.messageId,
      processInstanceId: 'coordinator-process',
    };
    expect(parseSharedInput('claim', claim)).toEqual(claim);
    for (const extra of [
      { taskId: 'task', expectedAttempt: 0 },
      { expectedPlanningAttempt: 0 },
      { expectedPactRound: 3 },
    ])
      expect(() => parseSharedInput('claim', { ...claim, ...extra })).toThrow(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
    const assignment = await claimCoordination(h.older, invitation);
    const renew = {
      ...envelope('coordination-renew-contract'),
      ...h.session,
      runId: h.older,
      kind: 'coordination',
      pactId: assignment.pactId,
      pactRound: 1,
      assignmentId: assignment.assignmentId,
      token: assignment.token,
      processInstanceId: assignment.processInstanceId,
      expectedLeaseRevision: 0,
      renewSequence: 1,
      progressSequence: 0,
      processState: 'running',
    };
    expect(parseSharedInput('lease_renew', renew)).toEqual(renew);
    for (const extra of [{ taskId: 'task', attempt: 0 }, { planningAttempt: 0 }, { pactRound: 3 }])
      expect(() => parseSharedInput('lease_renew', { ...renew, ...extra })).toThrow(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
  });
});
