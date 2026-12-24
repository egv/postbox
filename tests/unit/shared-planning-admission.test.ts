import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GitHubIssue } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import type * as Coordination from '../../src/domain/shared';
import { ActorService } from '../../src/services/actors';
import { sharedServiceAccess } from '../../src/services/shared-access';
import {
  AutomaticAdmissionConflict,
  AutomaticParentIneligible,
} from '../../src/services/shared-reconcile';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import {
  SharedPlanning,
  type SharedPlanningCollaborators,
} from '../../src/services/shared/shared-planning';
import { MemoryStore } from '../../src/store/memory';

const tenantId = 'shared:planning-admission';
const now = '2026-12-24T12:00:00.000Z';
const future = '2026-12-24T12:30:00.000Z';
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
type Status = { runId: string; ownerNeeded: boolean };

function fixture() {
  const store = new MemoryStore();
  stores.push(store);
  const clock = new FakeClock(new Date(now));
  const actors = new ActorService(store, clock);
  const scope: Coordination.SharedScopeRecord = {
    tenantId,
    scopeId: 'scope',
    installationId: '1',
    repositoryId: '2',
    owner: 'owner',
    repository: 'repo',
    integrationId: 'integration',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: ['test'],
    maxConcurrent: 2,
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
    poolId: 'pool',
    scopeIds: ['scope'],
    permissions: ['watch', 'plan'],
    repositories: [{ installationId: '1', repositoryId: '2' }],
    roles: ['planner'],
    capabilities: [],
    workspaces: [{ id: 'workspace', repositoryId: '2', isolation: 'isolated' }],
    maxConcurrent: 2,
    expiresAt: future,
    revokedAt: null,
  };
  const principal: Coordination.SharedPrincipal = {
    credentialId: credential.id,
    userId: credential.userId,
    poolId: credential.poolId,
    tenantId,
  };
  const parent: GitHubIssue = {
    id: 'parent',
    number: 7,
    title: 'Build the feature',
    body: '## Problem\nA useful change\n## Acceptance Criteria\n- Works\n## Out of Scope\nOther changes',
    labels: ['crew'],
    state: 'open',
    pullRequest: false,
    appCreator: false,
  };
  const github = {
    verifyRepository: vi.fn(async () => undefined),
    getIssue: vi.fn(async () => parent),
  };
  store.putSharedScope(scope);
  const boundRun = (
    _credential: Coordination.SharedCredential,
    runId: string,
  ): SharedRunContext => {
    const metadata = store.getSharedRun(tenantId, runId)!;
    return {
      metadata,
      scope: store.getSharedScope(tenantId, metadata.scopeId)!,
      run: store.getCrewRun(tenantId, runId)!,
      coordination: metadata.coordination!,
    };
  };
  const replay: SharedPlanningCollaborators<Status>['replay'] = (
    caller,
    operation,
    input,
    action,
  ) => {
    const existing = store.getSharedRequest(tenantId, caller.id, operation, input.requestId);
    if (existing) return existing.response as ReturnType<typeof action>;
    const response = action();
    store.putSharedRequest({
      tenantId,
      credentialId: caller.id,
      operation,
      ...input,
      userId: caller.userId,
      poolId: caller.poolId,
      createdAt: now,
      fingerprint: 'fingerprint',
      response,
    });
    return response;
  };
  const unused = () => {
    throw new Error('unexpected planning collaborator');
  };
  const collaborators = {
    asyncCredential: vi.fn(() => credential),
    scope: vi.fn((_caller: Coordination.SharedCredential, scopeId: string) =>
      store.getSharedScope(tenantId, scopeId)!,
    ),
    authorized: <T>(
      _caller: Coordination.SharedCredential,
      scopeId: string,
      operation: Coordination.SharedOperation,
      action: () => T,
    ) => sharedServiceAccess(principal, scopeId, operation)(action),
    boundRun: vi.fn(boundRun),
    currentSession: unused,
    currentAssignment: unused,
    designAuthorization: unused,
    held: unused,
    replay,
    github: () => github as unknown as NonNullable<Coordination.SharedConfiguration['github']>,
    planningPlacement: vi.fn(() => ({
      issueLabels: ['crew'],
      planningCapabilities: ['typescript'],
      planningChecks: ['test'],
    })),
    placementRules: unused,
    placedTask: unused,
    unionQaCapabilities: unused,
    unionQaChecks: unused,
    currentCandidateAuthority: unused,
    evaluateSessionReadiness: unused,
    dashboard: vi.fn(() => 'Planning dashboard'),
    openQuestion: vi.fn((context: SharedRunContext) => {
      context.metadata.questions = [
        {
          questionId: 'question',
          runId: context.run.id,
          githubIssueNumber: parent.number,
          question: 'Clarify the issue',
          reasonCategory: 'user_behavior_scope',
          impactedBoundary: 'Product scope',
          askedAt: now,
          status: 'open',
        },
      ];
    }),
    projectQuestion: vi.fn(
      async (
        _runId: string,
        _integrationId: string,
        _correlationId: string,
        authorize: () => void,
      ) => authorize(),
    ),
    questionBlocks: vi.fn((metadata: Coordination.SharedRunRecord) =>
      Boolean(metadata.questions?.some((question) => question.status === 'open')),
    ),
    publishInvitation: vi.fn(),
    refreshReady: vi.fn(),
    status: vi.fn(
      (_caller: Coordination.SharedCredential, input: Coordination.SharedStatusInput): Status => ({
        runId: input.runId,
        ownerNeeded: Boolean(store.getSharedRun(tenantId, input.runId)?.questions?.length),
      }),
    ),
  } satisfies SharedPlanningCollaborators<Status>;
  const planning = new SharedPlanning(store, clock, {}, tenantId, actors, collaborators);
  const admit: Coordination.SharedAdmitInput = {
    contractVersion: '1.0',
    requestId: 'admit',
    correlationId: 'correlation',
    scopeId: scope.scopeId,
    parentIssueId: parent.id,
    parentIssueNumber: parent.number,
  };
  return {
    store,
    clock,
    scope,
    credential,
    principal,
    parent,
    github,
    collaborators,
    planning,
    admit,
  };
}

describe('SharedPlanning admission without the facade', () => {
  it('pins placement and deduplicates admission by repository and parent, including replay', async () => {
    const f = fixture();
    const first = await f.planning.admit('bearer', f.admit, f.principal);
    expect(await f.planning.admit('bearer', f.admit, f.principal)).toEqual(first);
    expect(
      await f.planning.admit('bearer', { ...f.admit, requestId: 'again' }, f.principal),
    ).toEqual(first);
    expect(f.store.listSharedRuns(tenantId)).toHaveLength(1);
    expect(f.store.listActors(tenantId)).toHaveLength(1);
    expect(f.collaborators.publishInvitation).toHaveBeenCalledTimes(1);
    expect(f.collaborators.planningPlacement).toHaveBeenCalledTimes(1);
    expect(f.store.getSharedRun(tenantId, first.runId)).toMatchObject({
      issueLabels: ['crew'],
      planningCapabilities: ['typescript'],
      planningChecks: ['test'],
      planningState: 'queued',
      projection: { parentIssueNumber: 7 },
    });
    f.store.putSharedScope({ ...f.scope, scopeId: 'other' });
    await expect(
      f.planning.admit('bearer', { ...f.admit, scopeId: 'other', requestId: 'other' }, f.principal),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'parent belongs to another scope' });
    expect(f.store.listSharedRuns(tenantId)).toHaveLength(1);
    f.store.putSharedScope({ ...f.scope, scopeId: 'other', repositoryId: '3' });
    const otherRepository = await f.planning.admit(
      'bearer',
      { ...f.admit, scopeId: 'other', requestId: 'other-repository' },
      f.principal,
    );
    expect(otherRepository.runId).not.toBe(first.runId);
    expect(f.store.listSharedRuns(tenantId)).toHaveLength(2);
  });

  it('revalidates permission after GitHub even when the response was already saved', async () => {
    const f = fixture();
    const first = await f.planning.admit('bearer', f.admit, f.principal);
    f.github.getIssue.mockImplementationOnce(async () => {
      f.credential.permissions = ['plan'];
      return f.parent;
    });
    await expect(f.planning.admit('bearer', f.admit, f.principal)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(f.store.listSharedRuns(tenantId)).toHaveLength(1);
    expect(f.collaborators.publishInvitation).toHaveBeenCalledOnce();
    f.credential.permissions = ['watch'];
    expect(await f.planning.admit('bearer', f.admit, f.principal)).toEqual(first);
    expect(f.collaborators.publishInvitation).toHaveBeenCalledOnce();
  });

  it('opens and projects issue preflight questions before inviting a planner', async () => {
    const f = fixture();
    f.store.putSharedScope(Object.assign({}, f.scope, { strictIssueSections: true }));
    f.parent.body = 'Implement the feature';
    const result = await f.planning.admit('bearer', f.admit, f.principal);
    expect(result.ownerNeeded).toBe(true);
    expect(f.collaborators.openQuestion).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        numberedQuestions: [
          'What should the Problem section specify?',
          'What should the Acceptance Criteria section specify?',
          'What should the Out of Scope section specify?',
        ],
        reasonCategory: 'user_behavior_scope',
      }),
    );
    expect(f.collaborators.publishInvitation).not.toHaveBeenCalled();
    expect(f.collaborators.projectQuestion).toHaveBeenCalledWith(
      result.runId,
      'integration',
      'correlation',
      expect.any(Function),
    );
    expect(f.collaborators.asyncCredential).toHaveBeenCalledTimes(3);
  });

  it('leaves automatic preflight projection to the watcher', async () => {
    const f = fixture();
    f.store.putSharedScope(Object.assign({}, f.scope, { strictIssueSections: true }));
    f.parent.body = '';
    const fence = vi.fn();
    const result = await f.planning.admit('bearer', f.admit, f.principal, {
      scopeRevision: 1,
      fence,
    });
    expect(result.ownerNeeded).toBe(true);
    expect(f.collaborators.openQuestion).toHaveBeenCalledOnce();
    expect(f.collaborators.projectQuestion).not.toHaveBeenCalled();
    expect(fence).toHaveBeenCalledTimes(4);
  });

  it('preserves automatic error class identity and deduplicates before ambiguous ownership', async () => {
    const f = fixture();
    const automatic = { scopeRevision: 1, fence: vi.fn() };
    f.parent.state = 'closed';
    await expect(
      f.planning.admit('bearer', f.admit, f.principal, automatic),
    ).rejects.toBeInstanceOf(AutomaticParentIneligible);
    const manualError = await f.planning
      .admit('bearer', f.admit, f.principal)
      .catch((error: unknown) => error);
    expect(manualError).toBeInstanceOf(PostboxError);
    expect(manualError).not.toBeInstanceOf(AutomaticParentIneligible);
    f.parent.state = 'open';
    f.store.putSharedScope({ ...f.scope, scopeId: 'other' });
    await expect(
      f.planning.admit('bearer', f.admit, f.principal, automatic),
    ).rejects.toBeInstanceOf(AutomaticAdmissionConflict);
    expect(f.store.listSharedRuns(tenantId)).toEqual([]);
    const admitted = await f.planning.admit('bearer', f.admit, f.principal);
    expect(
      await f.planning.admit(
        'bearer',
        { ...f.admit, requestId: 'automatic' },
        f.principal,
        automatic,
      ),
    ).toEqual(admitted);
  });

  it('checks admission permission before GitHub and revalidates it after I/O', async () => {
    const f = fixture();
    f.credential.permissions = ['plan'];
    await expect(f.planning.admit('bearer', f.admit, f.principal)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(f.github.verifyRepository).not.toHaveBeenCalled();
    f.credential.permissions = ['watch'];
    f.github.getIssue.mockImplementationOnce(async () => {
      f.credential.permissions = ['plan'];
      return f.parent;
    });
    await expect(f.planning.admit('bearer', f.admit, f.principal)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(f.store.listSharedRuns(tenantId)).toEqual([]);
    expect(f.store.listCrewRuns(tenantId)).toEqual([]);
    expect(f.store.listActors(tenantId)).toEqual([]);
  });

  it('rejects a changed scope revision and automatic fence without local writes', async () => {
    const f = fixture();
    f.github.getIssue.mockImplementationOnce(async () => {
      f.store.putSharedScope({ ...f.scope, revision: 2 });
      return f.parent;
    });
    await expect(f.planning.admit('bearer', f.admit, f.principal)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'scope changed during admission',
    });
    const fenced = new Error('watch lease lost');
    const fence = vi.fn(() => {
      throw fenced;
    });
    await expect(
      f.planning.admit('bearer', f.admit, f.principal, { scopeRevision: 2, fence }),
    ).rejects.toBe(fenced);
    expect(f.store.listSharedRuns(tenantId)).toEqual([]);
    expect(f.store.listCrewRuns(tenantId)).toEqual([]);
    expect(f.store.listActors(tenantId)).toEqual([]);
  });

  it('rolls back run, mailbox, metadata and replay if invitation publication fails', async () => {
    const f = fixture();
    const failed = new Error('publication failed');
    f.collaborators.publishInvitation.mockImplementationOnce(() => {
      throw failed;
    });
    await expect(f.planning.admit('bearer', f.admit, f.principal)).rejects.toBe(failed);
    expect(f.store.listSharedRuns(tenantId)).toEqual([]);
    expect(f.store.listCrewRuns(tenantId)).toEqual([]);
    expect(f.store.listActors(tenantId)).toEqual([]);
    expect(
      f.store.getSharedRequest(tenantId, f.credential.id, 'admit', f.admit.requestId),
    ).toBeUndefined();
    const result = await f.planning.admit('bearer', f.admit, f.principal);
    expect(f.store.getCrewRun(tenantId, result.runId)).toMatchObject({ state: 'planning' });
  });
});
