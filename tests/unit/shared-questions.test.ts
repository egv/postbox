import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import { normalizeSharedRole } from '../../src/domain/shared';
import type * as Coordination from '../../src/domain/shared';
import type { CrewRun, Task } from '../../src/domain/types';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import {
  SharedQuestions,
  type SharedQuestionsCollaborators,
} from '../../src/services/shared/shared-questions';
import { MemoryStore } from '../../src/store/memory';
import { canonicalCrewPayload } from '../../src/store/store';

const tenantId = 'shared:questions';
const now = '2026-12-24T12:00:00.000Z';
const future = '2026-12-24T12:30:00.000Z';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const question = (
  patch: Partial<Coordination.GitHubQuestionThread> = {},
): Coordination.GitHubQuestionThread => ({
  questionId: 'question',
  runId: 'run',
  githubIssueNumber: 7,
  question: 'Which behavior should we preserve?',
  reasonCategory: 'user_behavior_scope',
  impactedBoundary: 'User-facing behavior',
  askedAt: now,
  status: 'open',
  questionCommentId: '100',
  ...patch,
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
  const credential: Coordination.SharedCredential = {
    id: 'credential',
    audience: 'shared-v1',
    tokenHash: 'token',
    userId: 'user',
    poolId: 'pool',
    scopeIds: ['scope'],
    permissions: ['plan'],
    repositories: [{ installationId: '1', repositoryId: '2' }],
    roles: ['worker', 'planner'],
    capabilities: [],
    workspaces: [{ id: 'workspace', repositoryId: '2', isolation: 'isolated' }],
    maxConcurrent: 2,
    expiresAt: future,
    revokedAt: null,
  };
  const principal: Coordination.SharedPrincipal = {
    credentialId: credential.id,
    userId: credential.userId,
    poolId: 'pool',
    tenantId,
  };
  const session: Coordination.SharedSessionRecord = {
    tenantId,
    scopeId: 'scope',
    sessionId: 'session',
    credentialId: credential.id,
    userId: 'user',
    poolId: 'pool',
    actorId: 'actor',
    hostId: 'host',
    agentId: 'agent',
    bootId: 'boot',
    generation: 1,
    roles: ['worker', 'planner'],
    capabilities: [],
    workspaceIds: ['workspace'],
    maxConcurrent: 2,
    runnerType: 'cli',
    provider: 'test',
    expiresAt: future,
    status: 'active',
    activity: 'idle',
    createdAt: now,
    updatedAt: now,
  };
  const assignment: Coordination.SharedAssignmentRecord = {
    assignmentId: 'assignment',
    kind: 'work',
    runId: 'run',
    scopeId: 'scope',
    taskId: 'task',
    attempt: 1,
    credentialId: credential.id,
    userId: 'user',
    poolId: 'pool',
    hostId: 'host',
    agentId: 'agent',
    sessionId: 'session',
    generation: 1,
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
    invitationMessageId: 'invitation',
  };
  const metadata: Coordination.SharedRunRecord = {
    tenantId,
    scopeId: 'scope',
    runId: 'run',
    parentIssueId: 'issue',
    planningAttempt: 1,
    planningState: 'complete',
    projectionState: 'confirmed',
    taskLabels: {},
    memberIdentities: [],
    projection: { parentIssueNumber: 7, tasks: {}, intents: [] },
    coordination: {
      coordinatorActorId: 'coordinator',
      invitations: [],
      assignments: [assignment],
      outcomes: [],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 1,
    },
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
  const task: Task = {
    id: 'task',
    tenantId,
    crewRunId: 'run',
    description: 'Build',
    dependsOn: [],
    state: 'in_progress',
    claimedBy: 'member',
    attempt: 1,
    createdAt: now,
    updatedAt: now,
  };
  store.insertCrewRun(run);
  store.insertTask(task);
  store.putSharedScope(scope);
  store.putSharedRun(metadata);
  const context = (): SharedRunContext => {
    const metadata = store.getSharedRun(tenantId, 'run')!;
    return {
      metadata,
      scope,
      run: store.getCrewRun(tenantId, 'run')!,
      coordination: metadata.coordination!,
    };
  };
  const details: Coordination.SharedGitHubIssueDetails = {
    id: 'issue',
    number: 7,
    title: 'Build',
    body: 'Clarified behavior',
    labels: ['crew'],
    state: 'open',
    pullRequest: false,
    appCreator: false,
    authorLogin: 'owner',
    assigneeLogins: ['assignee'],
  };
  const comments: Coordination.SharedGitHubComment[] = [];
  const github = {
    getIssueDetails: vi.fn(async () => details),
    getIssue: vi.fn(async () => details),
    listIssueCommentsDetailed: vi.fn(async () => comments),
    checkCollaboratorStanding: vi.fn(async () => false),
  };
  const config = {
    github: github as unknown as NonNullable<Coordination.SharedConfiguration['github']>,
  };
  const replay: SharedQuestionsCollaborators['replay'] = (credential, operation, input, action) => {
    const existing = store.getSharedRequest(tenantId, credential.id, operation, input.requestId);
    if (existing) return existing.response as ReturnType<typeof action>;
    const response = action();
    store.putSharedRequest({
      tenantId,
      credentialId: credential.id,
      operation,
      ...input,
      userId: credential.userId,
      poolId: credential.poolId,
      createdAt: now,
      fingerprint: 'fingerprint',
      response,
    });
    return response;
  };
  const leaseCalls = vi.fn();
  const fence = vi.fn();
  const collaborators = {
    asyncCredential: vi.fn(() => credential),
    boundRun: vi.fn(context),
    currentSession: vi.fn(() => session),
    accepted: vi.fn(() => false),
    hasRole: (
      authority: Pick<Coordination.SharedCredential, 'roles' | 'capabilities'>,
      role: Coordination.CanonicalSharedRole,
    ) => authority.roles.map(normalizeSharedRole).includes(role),
    leaseExpired: (assignment: Coordination.SharedAssignmentRecord) =>
      Date.parse(assignment.leaseExpiresAt) <= clock.now().getTime(),
    held: (assignment: Coordination.SharedAssignmentRecord) =>
      ['active', 'suspect'].includes(assignment.state),
    fenceAssignment: vi.fn(
      (
        _context: SharedRunContext,
        assignment: Coordination.SharedAssignmentRecord,
        _reason: string,
        _at: string,
        _workspace?: 'released' | 'unconfirmed',
      ) => {
        assignment.state = 'fenced';
      },
    ),
    replay,
    reconcileAuthority: vi.fn(() => ({ ...context(), credential })),
    observeRemote: vi.fn(async () => true),
    github: () => config.github,
    withLease: async <T>(integrationId: string, action: (fence: () => void) => Promise<T>) => {
      leaseCalls(integrationId);
      return action(fence);
    },
    project: vi.fn(async (_runId: string, authorize: () => void) => {
      authorize();
    }),
    resumePlanning: vi.fn(),
    refreshReady: vi.fn(),
    notify: vi.fn(),
  } satisfies SharedQuestionsCollaborators;
  const questions = new SharedQuestions(store, clock, config, tenantId, collaborators);
  const ask: Coordination.SharedQuestionAskInput = {
    contractVersion: '1.0',
    requestId: 'ask',
    correlationId: 'correlation',
    runId: 'run',
    sessionId: 'session',
    generation: 1,
    taskId: 'task',
    question: ' Which behavior? ',
    numberedQuestions: [' Preserve existing behavior? '],
    reasonCategory: 'user_behavior_scope',
    impactedBoundary: ' API ',
  };
  const save = (change: (metadata: Coordination.SharedRunRecord) => void) => {
    const metadata = context().metadata;
    change(metadata);
    store.putSharedRun(metadata);
  };
  return {
    store,
    clock,
    scope,
    credential,
    principal,
    session,
    assignment,
    metadata,
    run,
    task,
    context,
    details,
    comments,
    github,
    config,
    collaborators,
    questions,
    ask,
    save,
    leaseCalls,
    fence,
  };
}

describe('SharedQuestions blocking and authority', () => {
  it('distinguishes run-wide and task-specific open questions', () => {
    const { questions, metadata } = fixture();
    metadata.questions = [question({ taskId: 'task' })];
    expect(questions.questionBlocks(metadata)).toBe(false);
    expect(questions.questionBlocks(metadata, 'task')).toBe(true);
    expect(questions.questionBlocks(metadata, 'other')).toBe(false);
    metadata.questions!.push(question({ questionId: 'run-question' }));
    expect(questions.questionBlocks(metadata)).toBe(true);
    expect(questions.questionBlocks(metadata, 'other')).toBe(true);
    metadata.questions!.forEach((question) => {
      question.status = 'answered';
    });
    expect(questions.questionBlocks(metadata, 'task')).toBe(false);
  });

  it.each([
    'credential',
    'session',
    'generation',
    'workspace',
    'lease',
    'attempt',
    'state',
    'role',
  ])('rejects a worker with mismatched %s authority', (reason) => {
    const f = fixture();
    f.save((metadata) => {
      const assignment = metadata.coordination!.assignments[0]!;
      if (reason === 'credential') assignment.credentialId = 'other';
      if (reason === 'session') assignment.sessionId = 'other';
      if (reason === 'generation') assignment.generation++;
      if (reason === 'workspace') assignment.workspaceId = 'other';
      if (reason === 'lease') assignment.leaseExpiresAt = now;
      if (reason === 'attempt') assignment.attempt = 2;
      if (reason === 'state') assignment.state = 'suspect';
    });
    if (reason === 'role') f.session.roles = ['reviewer'];
    expect(() => f.questions.questionAuthority(f.credential, f.ask)).toThrow(
      'active PM or Dev assignment',
    );
  });

  it('permits the live owner and operators, but rejects accepted work and quarantine', () => {
    const f = fixture();
    expect(f.questions.questionAuthority(f.credential, f.ask)).toBe('assignment');
    f.credential.permissions = ['operator'];
    expect(
      f.questions.questionAuthority(f.credential, {
        ...f.ask,
        sessionId: undefined,
        generation: undefined,
      }),
    ).toBeUndefined();
    f.collaborators.accepted.mockReturnValue(true);
    expect(() => f.questions.questionAuthority(f.credential, f.ask)).toThrow('accepted work');
    f.save((metadata) => {
      metadata.reconciliation = { decisions: {}, blocked: 'repository_revoked' };
    });
    expect(() => f.questions.questionAuthority(f.credential, f.ask)).toThrow('quarantined');
  });
});

describe('SharedQuestions asking and replay', () => {
  it('relinquishes only the live owner and leaves unrelated tasks running', async () => {
    const f = fixture();
    f.save((metadata) =>
      metadata.coordination!.assignments.push(
        { ...f.assignment, assignmentId: 'other-owner', credentialId: 'other' },
        { ...f.assignment, assignmentId: 'other-task', taskId: 'other-task' },
      ),
    );
    const opened = await f.questions.askQuestion('token', f.ask, f.principal);
    expect(opened).toMatchObject({
      question: 'Which behavior?',
      numberedQuestions: ['Preserve existing behavior?'],
      impactedBoundary: 'API',
      status: 'open',
      taskId: 'task',
    });
    expect(
      f.collaborators.fenceAssignment.mock.calls.map((call) => [call[1].assignmentId, call[4]]),
    ).toEqual([
      ['assignment', 'released'],
      ['other-owner', 'unconfirmed'],
    ]);
    expect(f.store.getTask(tenantId, 'task')).toMatchObject({ state: 'blocked', claimedBy: null });
    expect(f.context().run.state).toBe('executing');
    expect(f.context().metadata).toMatchObject({
      ownerNeeded: true,
      waitReason: 'waiting_on_github_author',
      projectionState: 'pending',
    });
    expect(f.context().metadata.projection!.intents).toHaveLength(1);
    expect(f.context().coordination.assignments[2]!.state).toBe('active');
    expect(await f.questions.askQuestion('token', f.ask, f.principal)).toEqual(opened);
    expect(f.collaborators.fenceAssignment).toHaveBeenCalledTimes(2);
    expect(f.collaborators.project).toHaveBeenCalledTimes(2);
    expect(f.context().metadata.questions).toHaveLength(1);
    f.collaborators.currentSession.mockImplementation(() => {
      throw new PostboxError('FORBIDDEN', 'session revoked');
    });
    await expect(f.questions.askQuestion('token', f.ask, f.principal)).rejects.toThrow(
      'session revoked',
    );
  });

  it('parks planning for a run-wide question and rejects duplicates and terminal runs', () => {
    const f = fixture();
    f.save((metadata) => {
      metadata.planningState = 'claimed';
      metadata.coordination!.assignments.push({
        ...f.assignment,
        assignmentId: 'planning',
        kind: 'planning',
        taskId: undefined,
        planningAttempt: 1,
      });
    });
    const ask = { ...f.ask, taskId: undefined };
    expect(f.questions.questionAuthority(f.credential, ask)).toBe('planning');
    const opened = f.questions.openQuestion(f.context(), ask, 'planning');
    expect(opened.taskId).toBeUndefined();
    expect(f.context().run.state).toBe('paused');
    expect(f.context().metadata).toMatchObject({ planningAttempt: 2, planningState: 'queued' });
    expect(f.context().coordination.assignments[0]!.state).toBe('active');
    expect(() => f.questions.openQuestion(f.context(), ask)).toThrow('already open');
    f.store.updateCrewRun({ ...f.run, state: 'done' });
    expect(() => f.questions.openQuestion(f.context(), f.ask)).toThrow('cannot accept');
  });
});

describe('SharedQuestions projection and sync replay', () => {
  it('keeps projection lazy and fences its GitHub work after persisting the question', async () => {
    const f = fixture();
    expect(f.collaborators.project).not.toHaveBeenCalled();
    expect(f.leaseCalls).not.toHaveBeenCalled();
    f.collaborators.project.mockImplementation(async (_runId, authorize) => {
      expect(f.store.getSharedRequest(tenantId, 'credential', 'question_ask', 'ask')).toBeDefined();
      authorize();
      expect(f.fence).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      authorize();
      expect(f.fence).toHaveBeenCalledTimes(2);
    });
    await f.questions.askQuestion('token', f.ask, f.principal);
    expect(f.leaseCalls).toHaveBeenCalledWith('integration');
  });

  it('replays sync without GitHub or lease operations, while retaining current authorization', async () => {
    const f = fixture();
    const input: Coordination.SharedQuestionSyncInput = {
      contractVersion: '1.0',
      correlationId: 'correlation',
      requestId: 'sync',
      runId: 'run',
    };
    const first = await f.questions.syncQuestions('token', input, f.principal);
    expect(first).toEqual({ runId: 'run', questions: [] });
    f.leaseCalls.mockClear();
    f.collaborators.project.mockClear();
    f.collaborators.observeRemote.mockClear();
    expect(await f.questions.syncQuestions('token', input, f.principal)).toEqual(first);
    expect(f.leaseCalls).not.toHaveBeenCalled();
    expect(f.collaborators.project).not.toHaveBeenCalled();
    expect(f.collaborators.observeRemote).not.toHaveBeenCalled();
    f.collaborators.reconcileAuthority.mockImplementation(() => {
      throw new PostboxError('FORBIDDEN', 'operator revoked');
    });
    await expect(f.questions.syncQuestions('token', input, f.principal)).rejects.toThrow(
      'operator revoked',
    );
  });
});

const comment = (
  patch: Partial<Coordination.SharedGitHubComment> = {},
): Coordination.SharedGitHubComment => ({
  id: '101',
  body: 'Preserve the existing public behavior.',
  userLogin: 'Owner',
  userType: 'User',
  authorAssociation: 'NONE',
  createdAt: now,
  ...patch,
});
const hint = (
  patch: Partial<Coordination.SharedWebhookRecord> = {},
): Coordination.SharedWebhookRecord => ({
  tenantId,
  integrationId: 'integration',
  deliveryId: 'delivery',
  digest: 'digest',
  event: 'issues',
  action: 'edited',
  installationId: '1',
  repositoryIds: ['2'],
  receivedAt: now,
  state: 'queued',
  issue: { id: 'issue', number: 7 },
  issueActor: { userLogin: 'owner', userType: 'User' },
  issueAuthorLogin: 'owner',
  issueAssigneeLogins: [],
  issueLabels: ['crew'],
  ...patch,
});

describe('SharedQuestions answer ingestion and recovery', () => {
  it('ignores unauthorized, stale and bot comments, then records an owner answer as data and refreshes readiness', async () => {
    const f = fixture();
    f.save((metadata) => {
      metadata.questions = [question({ taskId: 'task' })];
      metadata.ownerNeeded = true;
      metadata.waitReason = 'waiting_on_github_author';
    });
    f.comments.push(
      comment({ id: '99' }),
      comment({ id: '102', userLogin: 'stranger' }),
      comment({ id: '103', userType: 'Bot', authorAssociation: 'OWNER' }),
      comment({ id: '104', createdAt: '2026-12-24T11:00:00.000Z' }),
      comment({ id: '105', body: '<!-- postbox --> auto-response' }),
      comment({ id: '106', body: '  ' }),
    );
    const ingest = () =>
      f.questions.ingestQuestionAnswers(
        f.collaborators.reconcileAuthority,
        'correlation',
        'question_sync',
      );
    await ingest();
    expect(f.context().metadata.questions![0]!.status).toBe('open');
    expect(f.store.listTaskDecisions(tenantId, 'run')).toEqual([]);
    f.comments.push(comment({ id: '107', body: 'Preserve the public behavior.' }));
    await ingest();
    expect(f.context().metadata.questions![0]).toMatchObject({
      status: 'answered',
      answerCommentId: '107',
      answeredByLogin: 'owner',
    });
    expect(f.context().metadata).toMatchObject({ ownerNeeded: false, waitReason: 'none' });
    const decisions = f.store.listTaskDecisions(tenantId, 'run');
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      taskId: 'task',
      decisionClass: 'C',
      decidedBy: 'github:@owner',
    });
    expect(decisions[0]!.choice).toContain('"commentId": "107"');
    expect(f.collaborators.refreshReady).toHaveBeenCalledWith(
      f.credential,
      expect.objectContaining({ metadata: expect.any(Object) }),
      'correlation',
      'question_sync',
    );
    expect(f.collaborators.resumePlanning).not.toHaveBeenCalled();
    await ingest();
    expect(f.store.listTaskDecisions(tenantId, 'run')).toHaveLength(1);
    expect(f.collaborators.refreshReady).toHaveBeenCalledTimes(1);
  });

  it('ingests authenticated comment hints and deduplicates one answer across question threads', async () => {
    const f = fixture();
    f.save((metadata) => {
      metadata.questions = [
        question({ taskId: 'task' }),
        question({ questionId: 'second', taskId: 'other' }),
      ];
      metadata.ownerNeeded = true;
    });
    f.store.putSharedWebhook(
      hint({
        event: 'issue_comment',
        comment: comment({ userLogin: 'assignee' }),
        issueActor: { userLogin: 'assignee', userType: 'User' },
        issueAssigneeLogins: ['assignee'],
      }),
    );
    await f.questions.ingestQuestionAnswers(
      f.collaborators.reconcileAuthority,
      'correlation',
      'reconcile',
    );
    expect(f.context().metadata.questions!.map((thread) => thread.status)).toEqual([
      'answered',
      'open',
    ]);
    expect(f.context().metadata.ownerNeeded).toBe(true);
    expect(f.store.listTaskDecisions(tenantId, 'run')).toHaveLength(1);
  });

  it('requires an authenticated changed parent after needs-author removal and verifies collaborator standing', async () => {
    const f = fixture();
    const parentHash = hash(canonicalCrewPayload({ title: f.details.title, body: f.details.body }));
    f.save((metadata) => {
      metadata.questions = [question()];
      metadata.reconciliation = {
        parentHash: 'old-hash',
        decisions: { scope: 'Waiting for clarification' },
      };
    });
    f.store.putSharedWebhook(hint({ issueBodySha256: hash('old body') }));
    const ingest = () =>
      f.questions.ingestQuestionAnswers(
        f.collaborators.reconcileAuthority,
        'correlation',
        'reconcile',
      );
    await ingest();
    expect(f.context().metadata.questions![0]!.status).toBe('open');
    f.store.putSharedWebhook(
      hint({
        deliveryId: 'edited',
        issueBodySha256: hash(f.details.body),
        issueActor: { userLogin: 'collaborator', userType: 'User' },
      }),
    );
    await ingest();
    expect(f.context().metadata.questions![0]!.status).toBe('open');
    f.github.checkCollaboratorStanding.mockResolvedValue(true);
    await ingest();
    expect(f.github.checkCollaboratorStanding).toHaveBeenCalledWith(f.scope, 'collaborator');
    expect(f.context().metadata.questions![0]).toMatchObject({
      status: 'answered',
      answeredByLogin: 'collaborator',
    });
    expect(f.context().metadata.questions![0]).not.toHaveProperty('answerCommentId');
    expect(f.context().metadata.reconciliation).toEqual({ parentHash, decisions: {} });
    expect(f.store.listTaskDecisions(tenantId, 'run')[0]).toMatchObject({
      rationale: 'Verified GitHub issue clarification',
    });
  });

  it('resumes paused planning after a run-wide answer while preserving another task wait', () => {
    const f = fixture();
    f.store.updateCrewRun({ ...f.run, state: 'paused' });
    f.save((metadata) => {
      metadata.questions = [question(), question({ questionId: 'task-question', taskId: 'task' })];
      metadata.planningState = 'queued';
      metadata.ownerNeeded = true;
      metadata.waitReason = 'waiting_on_github_author';
    });
    expect(
      f.store.transaction(() =>
        f.questions.recordQuestionAnswer(
          f.collaborators.reconcileAuthority(),
          question(),
          { comment: comment() },
          'correlation',
          'reconcile',
        ),
      ),
    ).toBe(true);
    expect(f.context().run.state).toBe('executing');
    expect(f.collaborators.resumePlanning).toHaveBeenCalledWith(
      f.credential,
      expect.any(Object),
      'correlation',
      'reconcile',
      'GitHub clarification received',
    );
    expect(f.collaborators.refreshReady).toHaveBeenCalledTimes(1);
    expect(f.context().metadata.ownerNeeded).toBe(true);
    expect(f.questions.questionBlocks(f.context().metadata)).toBe(false);
    expect(f.questions.questionBlocks(f.context().metadata, 'task')).toBe(true);
  });

  it('does not record answers if scope authority changes across a GitHub read', async () => {
    const f = fixture();
    f.save((metadata) => {
      metadata.questions = [question()];
    });
    f.comments.push(comment());
    f.github.listIssueCommentsDetailed.mockImplementation(async () => {
      f.collaborators.reconcileAuthority.mockImplementation(() => ({
        ...f.context(),
        scope: { ...f.scope, revision: 2 },
        credential: f.credential,
      }));
      return f.comments;
    });
    await expect(
      f.questions.ingestQuestionAnswers(
        f.collaborators.reconcileAuthority,
        'correlation',
        'reconcile',
      ),
    ).rejects.toThrow('authority changed');
    expect(f.store.listTaskDecisions(tenantId, 'run')).toEqual([]);
    expect(f.context().metadata.questions![0]!.status).toBe('open');
    expect(f.collaborators.refreshReady).not.toHaveBeenCalled();
  });
});

describe('SharedQuestions transactional recovery and asynchronous fences', () => {
  it('rolls back the answer and decision if readiness refresh fails, then recovers on retry', async () => {
    const f = fixture();
    f.save((metadata) => {
      metadata.questions = [question()];
    });
    f.comments.push(comment());
    f.collaborators.refreshReady.mockImplementationOnce(() => {
      throw new Error('refresh unavailable');
    });
    const ingest = () =>
      f.questions.ingestQuestionAnswers(
        f.collaborators.reconcileAuthority,
        'correlation',
        'question_sync',
      );
    await expect(ingest()).rejects.toThrow('refresh unavailable');
    expect(f.context().metadata.questions![0]!.status).toBe('open');
    expect(f.store.listTaskDecisions(tenantId, 'run')).toEqual([]);
    await ingest();
    expect(f.context().metadata.questions![0]!.status).toBe('answered');
    expect(f.store.listTaskDecisions(tenantId, 'run')).toHaveLength(1);
  });

  it('stops synchronization when the lease is lost during a remote comment read', async () => {
    const f = fixture();
    f.save((metadata) => {
      metadata.questions = [question()];
    });
    f.comments.push(comment());
    f.github.listIssueCommentsDetailed.mockImplementation(async () => {
      f.fence.mockImplementation(() => {
        throw new PostboxError('FORBIDDEN', 'lease lost');
      });
      return f.comments;
    });
    await expect(
      f.questions.syncQuestions(
        'token',
        { contractVersion: '1.0', correlationId: 'correlation', requestId: 'sync', runId: 'run' },
        f.principal,
      ),
    ).rejects.toThrow('lease lost');
    expect(f.store.listTaskDecisions(tenantId, 'run')).toEqual([]);
    expect(f.context().metadata.questions![0]!.status).toBe('open');
    expect(f.collaborators.project).not.toHaveBeenCalled();
    expect(
      f.store.getSharedRequest(tenantId, 'credential', 'question_sync', 'sync'),
    ).toBeUndefined();
  });
});

describe('SharedQuestions remaining waits and authority', () => {
  it('keeps a run paused when a task answer leaves its run-wide question open', async () => {
    const f = fixture();
    f.store.updateCrewRun({ ...f.run, state: 'paused' });
    f.save((metadata) => {
      metadata.questions = [question({ taskId: 'task' }), question({ questionId: 'run-question' })];
      metadata.ownerNeeded = true;
      metadata.waitReason = 'waiting_on_github_author';
      metadata.planningState = 'queued';
    });
    f.comments.push(comment());
    await f.questions.ingestQuestionAnswers(
      f.collaborators.reconcileAuthority,
      'correlation',
      'reconcile',
    );
    expect(f.context().metadata.questions!.map((thread) => thread.status)).toEqual([
      'answered',
      'open',
    ]);
    expect(f.context().run.state).toBe('paused');
    expect(f.context().metadata).toMatchObject({
      ownerNeeded: true,
      waitReason: 'waiting_on_github_author',
    });
    expect(f.collaborators.resumePlanning).not.toHaveBeenCalled();
    expect(f.collaborators.refreshReady).toHaveBeenCalledTimes(1);
  });

  it.each(['details', 'collaborator'] as const)(
    'rechecks authority after the %s request',
    async (step) => {
      const f = fixture();
      f.save((metadata) => {
        metadata.questions = [question()];
        metadata.reconciliation = { decisions: {}, parentHash: 'old' };
      });
      const revoke = () =>
        f.collaborators.reconcileAuthority.mockImplementation(() => {
          throw new PostboxError('FORBIDDEN', 'authority revoked');
        });
      if (step === 'details') {
        f.github.getIssueDetails.mockImplementation(async () => {
          revoke();
          return f.details;
        });
      } else {
        f.store.putSharedWebhook(
          hint({
            issueBodySha256: hash(f.details.body),
            issueActor: { userLogin: 'collaborator', userType: 'User' },
          }),
        );
        f.github.checkCollaboratorStanding.mockImplementation(async () => {
          revoke();
          return true;
        });
      }
      await expect(
        f.questions.ingestQuestionAnswers(
          f.collaborators.reconcileAuthority,
          'correlation',
          'reconcile',
        ),
      ).rejects.toThrow('authority revoked');
      expect(f.store.listTaskDecisions(tenantId, 'run')).toEqual([]);
      expect(f.context().metadata.questions![0]!.status).toBe('open');
    },
  );
});
