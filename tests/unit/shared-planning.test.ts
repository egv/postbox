import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import type {
  ArbiterDirective,
  CrossCrewArbiter,
  CrossCrewDependency,
  CrossCrewPlanContext,
} from '../../src/domain/cross-crew';
import type * as Coordination from '../../src/domain/shared';
import type { CrewRun } from '../../src/domain/types';
import { ActorService } from '../../src/services/actors';
import { HybridPeerArbiter } from '../../src/services/cross-crew';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import {
  SharedPlanning,
  declarationView,
  isCrossCrewDecision,
  type SharedPlanningCollaborators,
} from '../../src/services/shared/shared-planning';
import { MemoryStore } from '../../src/store/memory';

const tenantId = 'shared:planning';
const now = '2026-12-24T12:00:00.000Z';
const old = '2026-12-20T12:00:00.000Z';
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
const task = (
  key = 'work',
  patch: Partial<Coordination.SharedPlanTask> = {},
): Coordination.SharedPlanTask => ({
  key,
  title: key,
  description: `Implement ${key}`,
  dependsOn: [],
  substantial: false,
  integration: false,
  role: 'worker',
  capabilities: [],
  reviewCapabilities: [],
  ...patch,
});
const policy: Coordination.SharedEvidenceOnlyPolicy = {
  enabled: true,
  policyVersion: 'policy-v1',
  policyDigest: 'a'.repeat(64),
  allowedCategories: ['measurement'],
  requiredChecks: ['test'],
};
const declaration: Coordination.SharedEvidenceOnlyDeclaration = {
  category: 'measurement',
  policyVersion: policy.policyVersion,
  policyDigest: policy.policyDigest,
  requiredChecks: ['test', 'measure'],
};
function fixture(arbiters: readonly CrossCrewArbiter[] = []) {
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
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  const config: Coordination.SharedConfiguration = {
    collaborationId: 'planning',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 7),
    credentials: [],
    verifyRepository: async (repository) => repository,
  };
  const unused = (): never => {
    throw new Error('unexpected planning collaborator');
  };
  const collaborators: SharedPlanningCollaborators = {
    asyncCredential: unused,
    scope: unused,
    github: unused,
    authorized: unused,
    replay: unused,
    boundRun: unused,
    currentSession: unused,
    currentAssignment: unused,
    designAuthorization: unused,
    planningPlacement: unused,
    placementRules: unused,
    placedTask: unused,
    unionQaCapabilities: unused,
    unionQaChecks: unused,
    currentCandidateAuthority: unused,
    evaluateSessionReadiness: unused,
    held: () => false,
    dashboard: unused,
    openQuestion: unused,
    questionBlocks: unused,
    projectQuestion: unused,
    publishInvitation: unused,
    status: unused,
    refreshReady: unused,
  };
  const planning = new SharedPlanning(
    store,
    clock,
    config,
    tenantId,
    new ActorService(store, clock),
    collaborators,
    arbiters,
  );
  store.putSharedScope(scope);
  function addRun(
    runId: string,
    runPatch: Partial<CrewRun> = {},
    metadataPatch: Partial<Coordination.SharedRunRecord> = {},
  ): SharedRunContext {
    const run: CrewRun = {
      id: runId,
      tenantId,
      brief: runId,
      state: 'planning',
      workingContext: { repoPath: 'shared:2', isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 1, models: {} },
      summary: null,
      createdAt: now,
      updatedAt: now,
      ...runPatch,
    };
    const metadata: Coordination.SharedRunRecord = {
      tenantId,
      scopeId: scope.scopeId,
      runId,
      parentIssueId: `issue-${runId}`,
      planningAttempt: 1,
      planningState: 'claimed',
      projectionState: 'pending',
      taskLabels: {},
      memberIdentities: [],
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
      ...metadataPatch,
    };
    store.insertCrewRun(run);
    store.putSharedRun(metadata);
    return { run, metadata, scope, coordination: metadata.coordination! };
  }
  const context = addRun('local');
  const ids = new Map([
    ['work', 'local:work'],
    ['integration', 'local:integration'],
  ]);
  const proposal: Coordination.SharedPlannerProposal = {
    tasks: [task(), task('integration', { integration: true, dependsOn: ['work'] })],
    peerRelations: [
      { kind: 'sequence', targetRunId: 'peer', taskKeys: ['work'], gitMode: 'wait_only' },
    ],
  };
  return { planning, store, scope, context, addRun, ids, proposal, collaborators };
}

describe('SharedPlanning direct graph and evidence-only validation', () => {
  it('normalizes a single task without changing the caller proposal', () => {
    const { planning } = fixture();
    const input = task('only', { substantial: true });
    expect(planning.validateSharedPlan([input])).toEqual([
      { ...input, integration: true, substantial: false },
    ]);
    expect(input).toMatchObject({ integration: false, substantial: true });
    expect(
      planning.validateSharedPlan([task('existing', { substantial: true, existingIssueId: '7' })]),
    ).toMatchObject([{ integration: true, substantial: true, existingIssueId: '7' }]);
  });
  it('maps invalid initial graphs to the public BAD_REQUEST error', () => {
    const { planning } = fixture();
    for (const tasks of [
      [],
      [task('a'), task('a')],
      [task('a', { dependsOn: ['missing'] })],
      [task('a', { dependsOn: ['b'] }), task('b', { dependsOn: ['a'], integration: true })],
      [task('a'), task('b', { integration: true })],
      [task('a', { existingIssueId: '7' })],
    ]) {
      expect(() => planning.validateSharedPlan(tasks)).toThrowError(
        expect.objectContaining({
          code: 'BAD_REQUEST',
          message: 'invalid shared initial task graph',
        }),
      );
    }
  });
  it('accepts source delivery without declarations and a pinned permitted evidence declaration', () => {
    const { planning } = fixture();
    expect(() => planning.validateEvidenceOnlyDeclaration(undefined, {})).not.toThrow();
    expect(() =>
      planning.validateEvidenceOnlyDeclaration(policy, {
        deliveryMode: 'evidence_only',
        evidenceOnlyDeclaration: declaration,
      }),
    ).not.toThrow();
    for (const deliveryMode of [undefined, 'source'] as const) {
      expect(() =>
        planning.validateEvidenceOnlyDeclaration(policy, {
          deliveryMode,
          evidenceOnlyDeclaration: declaration,
        }),
      ).toThrowError(expect.objectContaining({ code: 'BAD_REQUEST' }));
    }
  });
  it('rejects disabled policy, missing declarations, disallowed categories, stale pins and omitted checks', () => {
    const { planning } = fixture();
    for (const pinned of [undefined, { ...policy, enabled: false }]) {
      expect(() =>
        planning.validateEvidenceOnlyDeclaration(pinned, {
          deliveryMode: 'evidence_only',
          evidenceOnlyDeclaration: declaration,
        }),
      ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
    }
    for (const invalid of [
      undefined,
      { ...declaration, category: 'reproduction' as const },
      { ...declaration, policyVersion: 'old' },
      { ...declaration, policyDigest: 'b'.repeat(64) },
      { ...declaration, requiredChecks: ['measure'] },
    ]) {
      expect(() =>
        planning.validateEvidenceOnlyDeclaration(policy, {
          deliveryMode: 'evidence_only',
          evidenceOnlyDeclaration: invalid,
        }),
      ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
    }
  });
});

describe('SharedPlanning direct arbitration', () => {
  it('resolves defaults, overrides and unsupported modes without invoking policy', () => {
    const evaluatePlan = vi.fn<() => ArbiterDirective>(() => ({ kind: 'allow' }));
    const arbiter: CrossCrewArbiter = {
      mode: 'team_lead',
      evaluatePlan,
      evaluateEvent: () => ({ kind: 'allow' }),
    };
    const { planning } = fixture([arbiter]);
    expect(planning.resolveCrossCrewCoordination({})).toMatchObject({
      coordinationMode: 'hybrid',
      pactTimeoutSeconds: 600,
      arbiter: expect.any(HybridPeerArbiter),
    });
    expect(
      planning.resolveCrossCrewCoordination({
        coordinationMode: 'team_lead',
        pactTimeoutSeconds: 30,
      }),
    ).toEqual({ coordinationMode: 'team_lead', pactTimeoutSeconds: 30, arbiter });
    expect(evaluatePlan).not.toHaveBeenCalled();
    expect(() =>
      fixture().planning.resolveCrossCrewCoordination({ coordinationMode: 'team_lead' }),
    ).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }));
    for (const pactTimeoutSeconds of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => planning.resolveCrossCrewCoordination({ pactTimeoutSeconds })).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
    }
  });
  it('maps proposal keys to native task IDs and persists accepted pacts, dependencies and decisions', () => {
    const { planning, store, context, addRun, ids, proposal } = fixture();
    addRun('peer', { createdAt: old });
    const arbitration = store.transaction(() =>
      planning.arbitratePlan(context, proposal, ids, now),
    );
    expect(arbitration.dependencies).toMatchObject([
      {
        dependentRunId: 'local',
        dependentTaskId: 'local:work',
        upstreamRunId: 'peer',
        state: 'waiting',
      },
    ]);
    expect(store.listCrossCrewPacts(tenantId, 'scope')).toHaveLength(0);
    store.transaction(() => planning.persistPlanCoordination('local', arbitration, now));
    expect(store.listCrossCrewPacts(tenantId, 'scope')).toMatchObject([
      { kind: 'sequence', decidedBy: 'cross-crew:hybrid', state: 'accepted' },
    ]);
    expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual(arbitration.dependencies);
    expect(store.listTaskDecisions(tenantId, 'local')).toMatchObject([
      { taskId: 'local:work', decisionClass: 'B', decidedBy: 'cross-crew:hybrid' },
    ]);
    const decision = store.listTaskDecisions(tenantId, 'local')[0]!;
    expect(isCrossCrewDecision(decision)).toBe(true);
    expect(isCrossCrewDecision({ ...decision, decidedBy: 'cross-crew:team_lead' })).toBe(true);
    expect(isCrossCrewDecision({ ...decision, decisionClass: 'C' })).toBe(false);
    expect(isCrossCrewDecision({ ...decision, decidedBy: 'planner' })).toBe(false);
    const repeated = planning.arbitratePlan(context, proposal, ids, now);
    expect(repeated).toMatchObject({ pacts: [], dependencies: [] });
    store.transaction(() => planning.persistPlanCoordination('local', repeated, now));
    expect(store.listTaskDecisions(tenantId, 'local')).toHaveLength(1);
  });
  it('rolls back all coordination records when persistence fails partway through', () => {
    const { planning, store, context, addRun, ids, proposal } = fixture();
    addRun('peer', { createdAt: old });
    const arbitration = planning.arbitratePlan(context, proposal, ids, now);
    const failure = new Error('injected dependency write failure');
    vi.spyOn(store, 'putCrossCrewDependency').mockImplementationOnce(() => {
      throw failure;
    });
    expect(() =>
      store.transaction(() => planning.persistPlanCoordination('local', arbitration, now)),
    ).toThrow(failure);
    expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual([]);
    expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([]);
    expect(store.listTaskDecisions(tenantId, 'local')).toEqual([]);
  });
  it('validates peer references even when a custom arbiter would allow everything', () => {
    const evaluatePlan = vi.fn<() => ArbiterDirective>(() => ({ kind: 'allow' }));
    const { planning, context, addRun, ids, proposal } = fixture([
      { mode: 'hybrid', evaluatePlan, evaluateEvent: () => ({ kind: 'allow' }) },
    ]);
    expect(() => planning.arbitratePlan(context, proposal, ids, now)).toThrowError(
      expect.objectContaining({ code: 'BAD_REQUEST', message: 'Unknown cross-crew peer run' }),
    );
    addRun('peer', { createdAt: old });
    for (const patch of [
      { upstreamTaskId: 'missing' },
      { taskKeys: ['missing'] },
      { taskKeys: [] },
    ]) {
      expect(() =>
        planning.arbitratePlan(
          context,
          {
            ...proposal,
            peerRelations: [{ ...proposal.peerRelations![0]!, ...patch }],
          },
          ids,
          now,
        ),
      ).toThrowError(expect.objectContaining({ code: 'BAD_REQUEST' }));
    }
    expect(evaluatePlan).not.toHaveBeenCalled();
  });
  it('rejects cyclic ledgers without writing proposed coordination', () => {
    const { planning, store, context, addRun, ids, proposal } = fixture();
    addRun('peer', { createdAt: old });
    const reverse: CrossCrewDependency = {
      depId: 'reverse',
      tenantId,
      scopeId: 'scope',
      dependentRunId: 'peer',
      upstreamRunId: 'local',
      gitMode: 'wait_only',
      state: 'satisfied',
      createdAt: old,
      updatedAt: now,
    };
    store.putCrossCrewDependency(reverse);
    expect(() =>
      store.transaction(() => {
        const arbitration = planning.arbitratePlan(context, proposal, ids, now);
        planning.persistPlanCoordination('local', arbitration, now);
      }),
    ).toThrowError(
      expect.objectContaining({ code: 'CONFLICT', message: 'Cross-crew dependency cycle' }),
    );
    expect(store.listCrossCrewPacts(tenantId, 'scope')).toEqual([]);
    expect(store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([reverse]);
  });
  it('keeps explicitly referenced closed peers and peers whose delivery is not complete', () => {
    const observed: CrossCrewPlanContext[] = [];
    const { planning, context, addRun, ids, proposal } = fixture([
      {
        mode: 'hybrid',
        evaluatePlan: (input) => {
          observed.push(input);
          return { kind: 'allow' };
        },
        evaluateEvent: () => ({ kind: 'allow' }),
      },
    ]);
    addRun('peer', { state: 'done', createdAt: old, updatedAt: old });
    addRun('unreferenced', { state: 'done', createdAt: old, updatedAt: old });
    addRun(
      'awaiting-delivery',
      { state: 'done', createdAt: old, updatedAt: old },
      {
        deliveryPr: {
          runId: 'awaiting-delivery',
          prNumber: 7,
          prUrl: 'https://example.test/7',
          headBranch: 'peer-branch',
          headSha: 'b'.repeat(40),
          baseBranch: 'main',
          updatedAt: old,
        },
      },
    );
    expect(planning.crossCrewRunSources('scope').map((source) => source.runId)).toEqual([
      'awaiting-delivery',
      'local',
    ]);
    planning.arbitratePlan(context, proposal, ids, now);
    expect(observed[0]!.blackboard.entries.map((entry) => entry.runId)).toEqual([
      'awaiting-delivery',
      'peer',
      'local',
    ]);
    expect(
      observed[0]!.blackboard.entries.find((entry) => entry.runId === 'local')!.tasks,
    ).toMatchObject([
      { taskId: 'local:work', dependsOn: [] },
      { taskId: 'local:integration', dependsOn: ['local:work'] },
    ]);
  });
  it('isolates an arbiter mutation from the submitted proposal and stored peer state', () => {
    const { planning, store, context, addRun, ids, proposal } = fixture([
      {
        mode: 'hybrid',
        evaluatePlan: (input) => {
          input.plan.tasks[0]!.title = 'mutated';
          input.blackboard.entries[0]!.title = 'mutated peer';
          return { kind: 'allow' };
        },
        evaluateEvent: () => ({ kind: 'allow' }),
      },
    ]);
    addRun('peer', { createdAt: old });
    planning.arbitratePlan(context, proposal, ids, now);
    expect(proposal.tasks[0]!.title).toBe('work');
    expect(store.getCrewRun(tenantId, 'peer')!.brief).toBe('peer');
  });
});

describe('SharedPlanning blackboard and declaration views', () => {
  it('preserves omitted declarations without leaking internal run metadata', () => {
    expect(declarationView({})).toEqual({});
    const declarations = {
      territory: [],
      contracts: ['contract'],
      peerRelations: [{ kind: 'sequence' as const, targetRunId: 'peer' }],
      internal: 'private metadata',
    };
    expect(declarationView(declarations)).toEqual({
      territory: [],
      contracts: ['contract'],
      peerRelations: declarations.peerRelations,
    });
  });

  it('revalidates scope and optional session authority before returning a replayed snapshot', () => {
    const { planning, scope, addRun, collaborators } = fixture();
    const credential: Coordination.SharedCredential = {
      id: 'observer',
      audience: 'shared-v1',
      tokenHash: 'hash',
      userId: 'observer',
      poolId: 'pool',
      scopeIds: ['scope'],
      permissions: ['audit'],
      repositories: [{ installationId: '1', repositoryId: '2' }],
      roles: [],
      capabilities: [],
      workspaces: [],
      maxConcurrent: 1,
      expiresAt: '2026-12-25T00:00:00.000Z',
      revokedAt: null,
    };
    collaborators.scope = () => scope;
    const cache = new Map<string, unknown>();
    let replayCalls = 0;
    collaborators.replay = <T>(
      _credential: Coordination.SharedCredential,
      _operation: Coordination.SharedOperation,
      input: { requestId: string },
      action: () => T,
    ): T => {
      replayCalls += 1;
      if (cache.has(input.requestId)) return cache.get(input.requestId) as T;
      const value = action();
      cache.set(input.requestId, value);
      return value;
    };
    addRun('peer', { createdAt: old });
    const input: Coordination.SharedBlackboardInput = {
      contractVersion: '1.0',
      correlationId: 'blackboard',
      requestId: 'snapshot',
      scopeId: 'scope',
      runId: 'local',
    };
    const initial = planning.blackboard(credential, input);
    expect(initial.entries.map((entry) => entry.runId)).toEqual(['peer']);
    addRun('later-peer');
    expect(planning.blackboard(credential, input)).toEqual(initial);
    expect(replayCalls).toBe(2);
    const revoked = new Error('scope access revoked');
    collaborators.scope = () => {
      throw revoked;
    };
    expect(() => planning.blackboard(credential, input)).toThrow(revoked);
    collaborators.scope = () => scope;
    const expired = new Error('session expired');
    collaborators.currentSession = () => {
      throw expired;
    };
    expect(() =>
      planning.blackboard(credential, { ...input, sessionId: 'session', generation: 1 }),
    ).toThrow(expired);
    expect(replayCalls).toBe(2);
    expect(() => planning.blackboard(credential, { ...input, runId: 'missing' })).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' }),
    );
  });
});
