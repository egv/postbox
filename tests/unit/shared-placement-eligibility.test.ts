import { describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import {
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedAssignmentRecord,
  type SharedConfiguration,
  type SharedCredential,
  type SharedGrantRecord,
  type SharedInvitationRecord,
  type SharedScopeRecord,
  type SharedSessionRecord,
} from '../../src/domain/shared';
import type { CrewRun, Task } from '../../src/domain/types';
import type { SharedRunWithPlacement } from '../../src/services/shared/shared-context';
import {
  SharedPlacement,
  type SharedPlacementCollaborators,
} from '../../src/services/shared/shared-placement';
import type { Store } from '../../src/store/store';

const now = '2026-12-24T12:00:00.000Z';
const future = '2026-12-24T12:01:00.000Z';
const tenantId = 'shared:test';
const pin = {
  profileVersion: '1',
  profileDigest: 'a'.repeat(64),
  inputsDigest: 'b'.repeat(64),
  requiredCapabilities: ['linux'],
};
const offer = () => ({
  scopeId: 'scope',
  checkId: 'test',
  ...pin,
  probedAt: now,
  expiresAt: future,
  probeDigest: 'd'.repeat(64),
});

function fixture() {
  const clock = new FakeClock(new Date(now));
  const scope: SharedScopeRecord = {
    tenantId,
    scopeId: 'scope',
    installationId: 'installation',
    repositoryId: 'repository',
    owner: 'owner',
    repository: 'repo',
    integrationId: 'integration',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: [],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  const credential: SharedCredential = {
    id: 'credential',
    audience: 'shared-v1',
    tokenHash: 'token',
    userId: 'user',
    poolId: 'pool',
    scopeIds: ['scope'],
    permissions: ['plan'],
    repositories: [{ installationId: 'installation', repositoryId: 'repository' }],
    roles: ['planner', 'worker', 'reviewer', 'qa'],
    capabilities: ['linux'],
    workspaces: [{ id: 'workspace', repositoryId: 'repository', isolation: 'isolated' }],
    maxConcurrent: 2,
    expiresAt: future,
    revokedAt: null,
  };
  const grant: SharedGrantRecord = {
    tenantId,
    scopeId: 'scope',
    poolId: 'pool',
    ownerUserId: 'user',
    roles: [...credential.roles],
    capabilities: ['linux'],
    workspaces: [...credential.workspaces],
    maxConcurrent: 2,
    enabled: true,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  const session: SharedSessionRecord = {
    tenantId,
    scopeId: 'scope',
    sessionId: 'session',
    credentialId: credential.id,
    userId: credential.userId,
    poolId: 'pool',
    actorId: 'actor',
    hostId: 'host',
    agentId: 'agent',
    bootId: 'boot',
    generation: 3,
    roles: [...credential.roles],
    capabilities: ['linux'],
    workspaceIds: ['workspace'],
    maxConcurrent: 2,
    runnerType: 'cli',
    provider: 'test',
    expiresAt: future,
    status: 'active',
    activity: 'idle',
    readiness: [offer()],
    readinessBinding: { sessionId: 'session', generation: 3 },
    protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
    createdAt: now,
    updatedAt: now,
  };
  const metadata: SharedRunWithPlacement = {
    tenantId,
    scopeId: 'scope',
    runId: 'run',
    parentIssueId: 'issue',
    planningAttempt: 1,
    planningState: 'complete',
    projectionState: 'confirmed',
    effectiveVerificationPolicy: {
      policyVersion: '1',
      policyDigest: 'c'.repeat(64),
      checks: { test: { ...pin } },
      rules: [],
      stageChecks: { work: ['test'], review: ['test'], qa: ['test'] },
    },
    taskLabels: {
      task: {
        key: 'task',
        title: 'Build',
        capabilities: ['linux'],
        reviewCapabilities: ['linux'],
        integration: false,
      },
    },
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
  };
  const task: Task = {
    id: 'task',
    tenantId,
    crewRunId: 'run',
    description: 'Build',
    dependsOn: [],
    state: 'ready',
    claimedBy: null,
    attempt: 1,
    createdAt: now,
    updatedAt: now,
  };
  const run: CrewRun = {
    id: 'run',
    tenantId,
    brief: 'Build',
    state: 'executing',
    workingContext: { repoPath: '/repo', isolation: 'worktree' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 1, models: {} },
    summary: null,
    createdAt: now,
    updatedAt: now,
  };
  const config: SharedConfiguration = {
    collaborationId: 'test',
    keyId: 'key',
    replayKey: new Uint8Array(32),
    credentials: [credential],
    verifyRepository: async (identity) => identity,
  };
  const store = {
    getCrewRun: vi.fn(() => run),
    listSharedSessions: vi.fn(() => [session]),
    listTasks: vi.fn(() => [task]),
    getTask: vi.fn(() => task),
  } satisfies Pick<Store, 'getCrewRun' | 'listSharedSessions' | 'listTasks' | 'getTask'>;
  const collaborators = {
    repositoryPaths: () => new Map<string, string>(),
    repositoryConfigReader: () => ({ read: () => ({}) }),
    currentSession: vi.fn(() => session),
    grant: vi.fn(() => grant),
    held: (assignment: SharedAssignmentRecord) => assignment.state === 'active',
    leaseExpired: (assignment: SharedAssignmentRecord) =>
      Date.parse(assignment.leaseExpiresAt) <= clock.now().getTime(),
    questionBlocks: vi.fn(() => false),
    prerequisites: vi.fn(() => true),
    accepted: vi.fn(() => false),
    outcomeFor: vi.fn(() => metadata.coordination!.outcomes[0]),
    workspaceKey: (kind: string, taskId?: string) => (taskId ? `${kind}:${taskId}` : kind),
    independentQa: vi.fn(() => true),
    waitingCandidateBaseContext: vi.fn(() => {
      throw new Error('unexpected waiting candidate');
    }),
  } satisfies SharedPlacementCollaborators;
  const placement = new SharedPlacement(store, clock, config, tenantId, collaborators);
  const invitation: SharedInvitationRecord = {
    messageId: 'invite',
    mailboxActorId: 'mailbox',
    kind: 'work',
    taskId: task.id,
    attempt: 1,
    state: 'active',
    eligibilityGeneration: 1,
  };
  const assignment: SharedAssignmentRecord = {
    assignmentId: 'assignment',
    kind: 'work',
    runId: 'run',
    scopeId: 'scope',
    taskId: 'task',
    attempt: 1,
    credentialId: credential.id,
    userId: credential.userId,
    poolId: session.poolId,
    hostId: session.hostId,
    agentId: session.agentId,
    sessionId: session.sessionId,
    generation: session.generation,
    memberId: 'member',
    workspaceId: 'workspace',
    tokenHash: 'token',
    processInstanceId: 'process',
    leaseRevision: 1,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: future,
    renewBy: future,
    noProgressDeadlineAt: future,
    continuousDeadlineAt: future,
    state: 'active',
    requiredChecks: [],
    createdAt: now,
    updatedAt: now,
    invitationMessageId: invitation.messageId,
  };
  return {
    placement,
    clock,
    scope,
    credential,
    grant,
    session,
    metadata,
    task,
    run,
    store,
    config,
    collaborators,
    invitation,
    assignment,
  };
}

describe('SharedPlacement live capability and authority checks', () => {
  it('reports missing capabilities until an active role-bearing host offers them, and clears claimed work', () => {
    const f = fixture();
    f.metadata.taskLabels.task!.capabilities = ['macos'];
    expect(f.placement.capabilityStarvation(f.metadata, f.scope)).toMatchObject([
      { label: 'Build' },
    ]);
    f.session.capabilities.push('macos');
    expect(f.placement.capabilityStarvation(f.metadata, f.scope)).toEqual([]);
    f.session.activity = 'draining';
    expect(f.placement.capabilityStarvation(f.metadata, f.scope)).toHaveLength(1);
    f.metadata.coordination!.assignments.push(f.assignment);
    expect(f.placement.capabilityStarvation(f.metadata, f.scope)).toEqual([]);
    f.assignment.leaseExpiresAt = now;
    expect(f.placement.capabilityStarvation(f.metadata, f.scope)).toHaveLength(1);
    f.run.state = 'done';
    expect(f.placement.capabilityStarvation(f.metadata, f.scope)).toEqual([]);
  });

  it('revalidates the exact session generation, role grants and isolated workspace pins', () => {
    const f = fixture();
    const options = { role: 'qa' as const, kind: 'qa' as const, workspaceId: 'workspace' };
    const authority = () =>
      f.placement.currentCandidateAuthority(f.scope, f.session, Date.parse(now), options);
    expect(authority()).toEqual({ credential: f.credential, grant: f.grant });
    expect(f.collaborators.currentSession).toHaveBeenCalledWith(
      f.credential,
      'scope',
      'session',
      3,
    );
    f.grant.workspaces[0]!.isolation = 'exclusive';
    expect(authority()).toBeUndefined();
    f.grant.workspaces[0]!.isolation = 'isolated';
    f.grant.roles = ['worker'];
    expect(authority()).toBeUndefined();
    f.grant.roles = ['qa'];
    f.session.workspaceIds = [];
    expect(authority()).toBeUndefined();
    f.session.workspaceIds = ['workspace'];
    f.collaborators.currentSession.mockImplementation(() => {
      throw new PostboxError('STALE_ASSIGNMENT', 'generation changed');
    });
    expect(authority()).toBeUndefined();
  });
});

describe('SharedPlacement readiness and invitation eligibility', () => {
  it.each(['expired', 'revoked', 'audience', 'user', 'pool', 'draining', 'scope', 'fenced'])(
    'rejects %s authority even with a fresh readiness offer',
    (reason) => {
      const f = fixture();
      if (reason === 'expired') f.credential.expiresAt = now;
      if (reason === 'revoked') f.credential.revokedAt = now;
      if (reason === 'audience') f.credential.audience = 'another-service';
      if (reason === 'user') f.credential.userId = 'another-user';
      if (reason === 'pool') f.credential.poolId = 'another-pool';
      if (reason === 'draining') f.session.activity = 'draining';
      if (reason === 'scope') f.session.scopeId = 'another-scope';
      if (reason === 'fenced') f.session.status = 'fenced';
      expect(
        f.placement.currentCandidateAuthority(f.scope, f.session, Date.parse(now), {
          requireNotDraining: true,
        }),
      ).toBeUndefined();
    },
  );

  it('honors planner permission and pool consent, handles revoked grants, and propagates unexpected errors', () => {
    const f = fixture();
    const authority = () =>
      f.placement.currentCandidateAuthority(f.scope, f.session, Date.parse(now), {
        role: 'planner',
        kind: 'planning',
      });
    expect(authority()).toBeDefined();
    f.credential.permissions = [];
    expect(authority()).toBeUndefined();
    f.credential.permissions = ['plan'];
    f.scope.plannerPoolIds = [];
    expect(authority()).toBeUndefined();
    f.scope.plannerPoolIds = ['pool'];
    f.collaborators.grant.mockImplementation(() => {
      throw new PostboxError('FORBIDDEN', 'grant revoked');
    });
    expect(authority()).toBeUndefined();
    f.collaborators.grant.mockImplementation(() => {
      throw new Error('store unavailable');
    });
    expect(authority).toThrow('store unavailable');
  });

  it.each(['expired', 'withdrawn', 'generation', 'session', 'grant', 'credential'])(
    'rejects %s readiness while preserving a valid control',
    (reason) => {
      const f = fixture();
      const readiness = () =>
        f.placement.evaluateSessionReadiness(
          'scope',
          f.metadata,
          'work',
          ['test'],
          f.session,
          f.grant.capabilities,
          f.credential.capabilities,
          Date.parse(now),
        );
      expect(readiness().eligible).toBe(true);
      if (reason === 'expired') f.session.readiness![0]!.expiresAt = now;
      if (reason === 'withdrawn') f.session.readiness = [];
      if (reason === 'generation') f.session.readinessBinding!.generation = 2;
      if (reason === 'session') f.session.capabilities = [];
      if (reason === 'grant') f.grant.capabilities = [];
      if (reason === 'credential') f.credential.capabilities = [];
      expect(readiness()).toMatchObject({
        eligible: false,
        status: 'waiting_unavailable',
        missingChecks: ['test'],
      });
    },
  );

  it('derives live wait diagnostics from current authority, offers and workspace pins', () => {
    const f = fixture();
    expect(f.placement.verificationReadinessWaits(f.metadata, f.scope)).toEqual([]);
    f.session.readiness = [];
    expect(f.placement.verificationReadinessWaits(f.metadata, f.scope)).toMatchObject([
      { stage: 'work', taskId: 'task', missingChecks: ['test'], status: 'waiting_unavailable' },
    ]);
    f.session.readiness = [offer()];
    f.metadata.coordination!.replacementWorkspaces = { 'work:task': 'replacement' };
    expect(f.placement.verificationReadinessWaits(f.metadata, f.scope)[0]!.onlineHostsChecked).toBe(
      0,
    );
    delete f.metadata.coordination!.replacementWorkspaces;
    f.collaborators.currentSession.mockImplementation(() => {
      throw new PostboxError('STALE_ASSIGNMENT', 'superseded');
    });
    expect(f.placement.verificationReadinessWaits(f.metadata, f.scope)[0]!.onlineHostsChecked).toBe(
      0,
    );
    f.metadata.taskLabels.task!.workChecks = ['unconfigured'];
    expect(f.placement.verificationReadinessWaits(f.metadata, f.scope)[0]).toMatchObject({
      status: 'unconfigured_mandatory_check',
      unconfiguredChecks: ['unconfigured'],
    });
    f.metadata.coordination!.assignments.push(f.assignment);
    expect(f.placement.verificationReadinessWaits(f.metadata, f.scope)).toEqual([]);
  });

  it('preserves selected workers, workspace pins and required verification protocol', () => {
    const f = fixture();
    const eligible = () =>
      f.placement.eligible(f.credential, f.session, f.scope, f.metadata, f.invitation);
    expect(eligible()).toBe(true);
    f.session.protocolCapabilities = [];
    expect(eligible()).toBe(false);
    f.session.protocolCapabilities = [VERIFICATION_JOBS_PROTOCOL_V1];
    f.metadata.taskLabels.task!.selectedMemberId = 'chosen';
    expect(eligible()).toBe(false);
    f.metadata.memberIdentities.push({
      memberId: 'chosen',
      sessionId: 'session',
      role: 'worker',
      number: 1,
    });
    expect(eligible()).toBe(true);
    f.metadata.coordination!.replacementWorkspaces = { 'work:task': 'replacement' };
    expect(eligible()).toBe(false);
    delete f.metadata.coordination!.replacementWorkspaces;
    f.session.capabilities = [];
    expect(eligible()).toBe(false);
  });

  it('keeps review independence and exact producer outcome bindings', () => {
    const f = fixture();
    f.task.state = 'completed';
    f.invitation.kind = 'review';
    f.invitation.sourceDigest = 'source';
    f.invitation.checksDigest = 'checks';
    f.metadata.coordination!.assignments.push(f.assignment);
    f.metadata.coordination!.outcomes.push({
      taskId: 'task',
      attempt: 1,
      assignmentId: f.assignment.assignmentId,
      outcome: 'completed',
      sourceDigest: 'source',
      evidenceDigest: 'evidence',
      checks: [],
      checksDigest: 'checks',
      artifacts: [],
      completedAt: now,
    });
    const eligible = () =>
      f.placement.eligible(f.credential, f.session, f.scope, f.metadata, f.invitation);
    expect(f.placement.requiresDistinctReviewUser(f.scope)).toBe(true);
    expect(eligible()).toBe(false);
    f.scope.reviewIndependence = 'distinct_member';
    expect(f.placement.requiresDistinctReviewUser(f.scope)).toBe(false);
    expect(eligible()).toBe(true);
    f.scope.reviewIndependence = 'distinct_user';
    f.assignment.userId = 'producer';
    expect(eligible()).toBe(true);
    f.invitation.sourceDigest = 'stale';
    expect(eligible()).toBe(false);
  });

  it('requires an active owned claim at the current generation with an unexpired lease', () => {
    const f = fixture();
    f.invitation.state = 'claimed';
    f.invitation.assignmentId = f.assignment.assignmentId;
    f.metadata.coordination!.assignments.push(f.assignment);
    const owned = () =>
      f.placement.isOwnedActiveClaimedInvitation(f.metadata, f.session, f.invitation);
    expect(owned()).toBe(true);
    f.assignment.generation -= 1;
    expect(owned()).toBe(false);
    f.assignment.generation = f.session.generation;
    f.assignment.sessionId = 'other';
    expect(owned()).toBe(false);
    f.assignment.sessionId = f.session.sessionId;
    f.assignment.state = 'fenced';
    expect(owned()).toBe(false);
    f.assignment.state = 'active';
    f.assignment.leaseExpiresAt = now;
    expect(owned()).toBe(false);
  });
});
