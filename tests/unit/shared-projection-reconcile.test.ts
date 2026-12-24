import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import type * as Coordination from '../../src/domain/shared';
import type { CrewRun } from '../../src/domain/types';
import type { SharedReconcileContext } from '../../src/services/shared/shared-context';
import {
  SharedProjection,
  type SharedProjectionCollaborators,
} from '../../src/services/shared/shared-projection';
import { MemoryStore } from '../../src/store/memory';

const tenantId = 'shared:projection-reconcile';
const now = '2026-12-24T12:00:00.000Z';
const later = '2026-12-24T13:00:00.000Z';
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function fixture() {
  const store = new MemoryStore();
  stores.push(store);
  const clock = new FakeClock(new Date(now));
  const scope: Coordination.SharedScopeRecord = {
    tenantId,
    scopeId: 'scope',
    installationId: '1',
    repositoryId: '2',
    owner: 'owner',
    repository: 'repo',
    integrationId: 'integration',
    eligibleLabel: 'crew',
    allowedPoolIds: [],
    plannerPoolIds: [],
    requiredChecks: [],
    maxConcurrent: 1,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  const credential: Coordination.SharedCredential = {
    id: 'credential',
    audience: 'shared-v1',
    tokenHash: 'token',
    userId: 'user',
    poolId: null,
    scopeIds: ['scope'],
    permissions: ['reconcile'],
    repositories: [{ installationId: '1', repositoryId: '2' }],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 1,
    expiresAt: later,
    revokedAt: null,
  };
  const principal: Coordination.SharedPrincipal = {
    tenantId,
    credentialId: credential.id,
    userId: credential.userId,
    poolId: null,
  };
  const run: CrewRun = {
    id: 'run',
    tenantId,
    brief: 'Parent\nBody',
    state: 'executing',
    workingContext: { repoPath: '/tmp/projection', isolation: 'worktree' },
    config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
    summary: null,
    createdAt: now,
    updatedAt: now,
  };
  const metadata: Coordination.SharedRunRecord = {
    tenantId,
    scopeId: scope.scopeId,
    runId: run.id,
    parentIssueId: '7',
    planningAttempt: 1,
    planningState: 'planned',
    projectionState: 'confirmed',
    stage: 'in_dev',
    taskLabels: {},
    memberIdentities: [],
    projection: { parentIssueNumber: 7, tasks: {}, intents: [] },
    coordination: {
      coordinatorActorId: 'coordinator',
      invitations: [],
      assignments: [],
      outcomes: [],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 1,
    },
  };
  store.putSharedScope(scope);
  store.insertCrewRun(run);
  store.putSharedRun(metadata);
  const events: string[] = [];
  const context = (): SharedReconcileContext => {
    const metadata = store.getSharedRun(tenantId, run.id)!;
    return { credential, scope, run, metadata, coordination: metadata.coordination! };
  };
  const unused = (): never => {
    throw new Error('unexpected projection collaborator');
  };
  const getIssue = vi.fn(async () => ({
    id: metadata.parentIssueId,
    number: 7,
    title: 'Parent',
    body: 'Body',
    labels: ['crew'],
    state: 'open',
    pullRequest: false,
    appCreator: false,
  }));
  const github = { getIssue } as unknown as NonNullable<Coordination.SharedConfiguration['github']>;
  const config = { github, verifyRepository: vi.fn(async () => scope) };
  const collaborators: SharedProjectionCollaborators = {
    authenticate: () => ({ principal, credential }),
    asyncCredential: () => credential,
    boundRun: context,
    github: () => github,
    withLease: async (_integrationId, action) => {
      events.push('lease');
      const result = await action(() => events.push('fence'));
      events.push('lease-returned');
      return result;
    },
    replay: (currentCredential, operation, input, action) => {
      events.push('replay');
      const cached = store.getSharedRequest(
        tenantId,
        currentCredential.id,
        operation,
        input.requestId,
      );
      if (cached) return cached.response as ReturnType<typeof action>;
      const response = action();
      store.putSharedRequest({
        tenantId,
        credentialId: currentCredential.id,
        operation,
        ...input,
        userId: currentCredential.userId,
        poolId: currentCredential.poolId,
        fingerprint: 'fixture',
        response,
        createdAt: now,
      });
      return response;
    },
    taskView: unused,
    artifactAllowed: unused,
    capabilityStarvation: unused,
    verificationReadinessWaits: unused,
    deliveryEnabled: unused,
    changes: unused,
    outcomeFor: unused,
    qaCapabilitiesOf: unused,
    hasRole: unused,
    failDownstreamCrossCrewDependenciesInTx: unused,
    notify: unused,
    ingestQuestionAnswers: async () => {
      events.push('questions');
    },
    refreshReady: () => {
      events.push('ready');
    },
    advanceDelivery: async () => {
      events.push('delivery');
    },
    reconcileDeliveryPullRequest: async () => {
      events.push('pull-request');
    },
  };
  const projection = new SharedProjection(store, clock, config, tenantId, collaborators);
  const input: Coordination.SharedReconcileInput = {
    contractVersion: '1.0',
    requestId: 'request',
    correlationId: 'correlation',
    runId: run.id,
  };
  return {
    store,
    clock,
    scope,
    credential,
    principal,
    run,
    metadata,
    events,
    context,
    getIssue,
    config,
    collaborators,
    projection,
    input,
  };
}

const result = { runId: 'run', revision: 4, confirmed: 2, pending: 0, uncertain: 0, blocked: 0 };
const intent = (
  key: string,
  state: Coordination.SharedProjectionIntent['state'],
  patch: Partial<Coordination.SharedProjectionIntent> = {},
): Coordination.SharedProjectionIntent => ({
  key,
  kind: 'child',
  state,
  marker: `<!-- ${key} -->`,
  generation: 1,
  retries: 0,
  desiredRevision: 1,
  payloadHash: key,
  ...patch,
});

describe('SharedProjection reconciliation boundaries', () => {
  it.each([false, true])(
    'preserves callbacks and reprojects only after delivery changes: %s',
    async (changesDelivery) => {
      const f = fixture();
      vi.spyOn(f.projection, 'observeRemote').mockImplementation(async (_runId, authorize) => {
        authorize();
        f.events.push('remote');
        return true;
      });
      vi.spyOn(f.projection, 'syncVerificationAlertIntentsInTx').mockImplementation(() => {
        f.events.push('alerts');
        return false;
      });
      const projector = f.projection.projector();
      const project = vi
        .spyOn(projector, 'reconcile')
        .mockImplementation(async (_runId, authorize) => {
          authorize();
          f.events.push('project');
          return { ...result, revision: f.events.filter((event) => event === 'project').length };
        });
      vi.spyOn(f.projection, 'projector').mockReturnValue(projector);
      f.collaborators.reconcileDeliveryPullRequest = async () => {
        f.events.push('pull-request');
        if (changesDelivery) {
          const metadata = f.store.getSharedRun(tenantId, 'run')!;
          metadata.stage = 'in_qa';
          f.store.putSharedRun(metadata);
        }
      };

      const response = await f.projection.runProjectionPass(f.context, 'correlation');

      expect(f.events).toEqual([
        'remote',
        'questions',
        'alerts',
        'project',
        'ready',
        'delivery',
        'pull-request',
        ...(changesDelivery ? ['project'] : []),
      ]);
      expect(project).toHaveBeenCalledTimes(changesDelivery ? 2 : 1);
      expect(response.revision).toBe(changesDelivery ? 2 : 1);
    },
  );

  it('persists and replays the exact reconcile response without acquiring another lease', async () => {
    const f = fixture();
    const pass = vi
      .spyOn(f.projection, 'runProjectionPass')
      .mockImplementation(async (authorize) => {
        authorize();
        f.events.push('pass');
        return result;
      });
    expect(await f.projection.reconcile('token', f.input, f.principal)).toEqual(result);
    expect(f.events).toEqual(['lease', 'fence', 'pass', 'lease-returned', 'replay']);
    f.events.length = 0;
    pass.mockRejectedValue(new Error('cached reconcile must not project'));

    expect(await f.projection.reconcile('token', f.input, f.principal)).toEqual(result);
    expect(pass).toHaveBeenCalledTimes(1);
    expect(f.events).toEqual(['replay']);
  });

  it('rechecks authority after projection before refreshing or delivering', async () => {
    const f = fixture();
    let revoked = false;
    const authorize = () => {
      if (revoked) throw new PostboxError('FORBIDDEN', 'authority revoked');
      return f.context();
    };
    vi.spyOn(f.projection, 'observeRemote').mockResolvedValue(true);
    const projector = f.projection.projector();
    vi.spyOn(projector, 'reconcile').mockImplementation(async () => {
      revoked = true;
      return result;
    });
    vi.spyOn(f.projection, 'projector').mockReturnValue(projector);
    const before = f.store.getSharedRun(tenantId, 'run');

    await expect(f.projection.runProjectionPass(authorize, 'correlation')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'authority revoked',
    });

    expect(f.events).toEqual(['questions']);
    expect(f.store.getSharedRun(tenantId, 'run')).toEqual(before);
  });

  it('does not save a replay after authority is revoked while the lease returns', async () => {
    const f = fixture();
    let revoked = false;
    f.collaborators.asyncCredential = () => {
      if (revoked) throw new PostboxError('FORBIDDEN', 'authority revoked');
      return f.credential;
    };
    f.collaborators.withLease = async (_integrationId, action) => {
      const response = await action(() => undefined);
      revoked = true;
      return response;
    };
    vi.spyOn(f.projection, 'runProjectionPass').mockResolvedValue(result);

    await expect(f.projection.reconcile('token', f.input, f.principal)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'authority revoked',
    });

    expect(
      f.store.getSharedRequest(tenantId, f.credential.id, 'reconcile', f.input.requestId),
    ).toBeUndefined();
    expect(f.events).not.toContain('replay');
  });

  it('replays rate-limited counts while excluding cleared outstanding alerts', async () => {
    const f = fixture();
    const metadata = f.store.getSharedRun(tenantId, 'run')!;
    metadata.reconciliation = { decisions: { scope: 'Owner must decide' } };
    metadata.projection!.intents = [
      intent('confirmed', 'confirmed'),
      intent('pending', 'pending'),
      intent('sending', 'sending'),
      intent('uncertain', 'uncertain'),
      intent('blocked', 'blocked'),
      ...(['pending', 'sending', 'uncertain', 'blocked', 'confirmed'] as const).map((state) =>
        intent(`cleared-${state}`, state, { kind: 'verification_alert', alertStatus: 'cleared' }),
      ),
    ];
    f.store.putSharedRun(metadata);
    f.store.putSharedReconcileLease({
      tenantId,
      integrationId: f.scope.integrationId,
      holder: 'holder',
      generation: 1,
      expiresAt: later,
      retries: 1,
      lastError: 'RATE_LIMITED',
      nextAttemptAt: later,
    });
    const pass = vi.spyOn(f.projection, 'runProjectionPass');
    const expected = {
      runId: 'run',
      revision: f.store.getCrewRevision(tenantId, 'run'),
      confirmed: 2,
      pending: 1,
      uncertain: 2,
      blocked: 2,
    };
    expect(await f.projection.reconcile('token', f.input, f.principal)).toEqual(expected);
    expect(f.events).toEqual(['replay']);
    f.clock.advanceMs(3_600_001);
    metadata.projection!.intents = [];
    f.store.putSharedRun(metadata);
    expect(await f.projection.reconcile('token', f.input, f.principal)).toEqual(expected);
    expect(pass).not.toHaveBeenCalled();
    expect(f.events).toEqual(['replay', 'replay']);
  });

  it.each(['repository', 'issue'] as const)(
    'fences automatic projection after awaiting %s authority',
    async (boundary) => {
      const f = fixture();
      let expired = false;
      if (boundary === 'repository')
        f.config.verifyRepository.mockImplementation(async () => {
          expired = true;
          return f.scope;
        });
      else {
        const parent = await f.getIssue();
        f.getIssue.mockClear().mockImplementation(async () => {
          expired = true;
          return parent;
        });
      }
      const fence = vi.fn(() => {
        if (expired) throw new PostboxError('FORBIDDEN', 'projection lease expired');
      });
      const questions = vi.spyOn(f.collaborators, 'ingestQuestionAnswers');
      const before = f.store.getSharedRun(tenantId, 'run');

      await expect(f.projection.projectAutomatically('token', 'run', fence)).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'projection lease expired',
      });

      expect(f.store.getSharedRun(tenantId, 'run')).toEqual(before);
      expect(questions).not.toHaveBeenCalled();
      expect(fence).toHaveBeenCalled();
      expect(f.getIssue).toHaveBeenCalledTimes(boundary === 'repository' ? 0 : 1);
    },
  );
});
