import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { format, resolveConfig } from 'prettier';
import type { GitHubIssue } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import type { CrossCrewArbiter, CrossCrewPlanContext } from '../../src/domain/cross-crew';
import { PostboxError } from '../../src/domain/errors';
import type * as Coordination from '../../src/domain/shared';
import type { CrewRun } from '../../src/domain/types';
import type {
  SharedAssignmentContext,
  SharedRunContext,
} from '../../src/services/shared/shared-context';
import {
  SharedPlanning,
  type SharedPlanningCollaborators,
} from '../../src/services/shared/shared-planning';
import { MemoryStore } from '../../src/store/memory';
import { canonicalCrewPayload } from '../../src/store/store';
import { loadConfig } from '../../src/config/config';
import {
  MAX_CAPABILITY_TAGS,
  type PlacementConfig,
  type PlacementRule,
} from '../../src/domain/placement-rules';
import type { SharedPlanTask, SharedScopeRecord } from '../../src/domain/shared';
import { ProjectConfigService } from '../../src/services/project-config';
import {
  parseSharedRepoPaths as publicParseSharedRepoPaths,
  SHARED_REPO_PATHS_ENV as publicSharedRepoPathsEnv,
} from '../../src/services/shared';
import type { SharedRunWithPlacement } from '../../src/services/shared/shared-context';
import {
  SharedPlacement,
  SHARED_REPO_PATHS_ENV,
  parseSharedRepoPaths,
  validateScopeVerificationPolicy,
  type SharedPlacementCollaborators,
} from '../../src/services/shared/shared-placement';

const scope = (patch: Partial<SharedScopeRecord> = {}): SharedScopeRecord => ({
  tenantId: 'shared:test',
  scopeId: 'scope',
  installationId: '1',
  repositoryId: '2',
  owner: 'Owner',
  repository: 'Repo',
  integrationId: 'integration',
  eligibleLabel: 'crew',
  allowedPoolIds: [],
  plannerPoolIds: [],
  requiredChecks: ['test'],
  maxConcurrent: 1,
  enabled: true,
  acceptedDesignReceiptId: 'design',
  revision: 1,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
  ...patch,
});
const metadata = (patch: Partial<SharedRunWithPlacement> = {}): SharedRunWithPlacement => ({
  tenantId: 'shared:test',
  scopeId: 'scope',
  runId: 'run',
  parentIssueId: 'issue',
  planningAttempt: 0,
  planningState: 'queued',
  projectionState: 'pending',
  taskLabels: {},
  memberIdentities: [],
  ...patch,
});
const task = (patch: Partial<SharedPlanTask> = {}): SharedPlanTask => ({
  key: 'task',
  title: 'Update src/main.ts',
  description: 'Implement the change',
  dependsOn: [],
  substantial: true,
  integration: false,
  role: 'worker',
  capabilities: ['planner-tag', 'qa'],
  reviewCapabilities: ['review-tag'],
  ...patch,
});
const rule = (id: string, patch: Partial<PlacementRule> = {}): PlacementRule => ({
  id,
  match: { labels: ['crew'] },
  requireCapabilities: [id],
  ...patch,
});
const pin = { profileVersion: '1', profileDigest: 'a'.repeat(64) };
type ConfigurationCollaborators = Pick<
  SharedPlacementCollaborators,
  'repositoryPaths' | 'repositoryConfigReader' | 'placementRulesResolver'
>;
const createPlacement = (collaborators: ConfigurationCollaborators) => {
  const unused = () => {
    throw new Error('placement configuration must not call eligibility collaborators');
  };
  return new SharedPlacement(
    { getCrewRun: unused, listSharedSessions: unused, listTasks: unused, getTask: unused },
    { now: unused },
    {
      collaborationId: 'test',
      keyId: 'key',
      replayKey: new Uint8Array(32),
      credentials: [],
      verifyRepository: async (repository) => repository,
    },
    'shared:test',
    {
      currentSession: unused,
      grant: unused,
      held: unused,
      leaseExpired: unused,
      questionBlocks: unused,
      prerequisites: unused,
      accepted: unused,
      outcomeFor: unused,
      workspaceKey: unused,
      independentQa: unused,
      waitingCandidateBaseContext: unused,
      ...collaborators,
    },
  );
};
const makePlacement = (
  collaborators: Omit<ConfigurationCollaborators, 'repositoryPaths'> = {
    repositoryConfigReader: () => ({ read: () => ({}) }),
  },
  mapping = '',
) => {
  const paths = parseSharedRepoPaths(mapping);
  return createPlacement({ ...collaborators, repositoryPaths: () => paths });
};
const tempPaths: string[] = [];
afterEach(() => {
  for (const path of tempPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('SharedPlacement repository mapping and configuration', () => {
  it('normalizes mappings, keeps the first duplicate and rejects malformed entries without echoing them', () => {
    expect(publicParseSharedRepoPaths).toBe(parseSharedRepoPaths);
    expect(publicSharedRepoPathsEnv).toBe(SHARED_REPO_PATHS_ENV);
    expect([...parseSharedRepoPaths(undefined)]).toEqual([]);
    expect([
      ...parseSharedRepoPaths(
        ` Owner/Repo=/first ${delimiter}${delimiter}owner/repo=/second${delimiter}a/b=/other`,
      ),
    ]).toEqual([
      ['owner/repo', '/first'],
      ['a/b', '/other'],
    ]);
    for (const entry of ['owner/repo=secret-relative', 'owner/repo/extra=/secret', '=/secret']) {
      expect(() => parseSharedRepoPaths(entry)).toThrowError(
        expect.objectContaining({
          code: 'INVALID_BODY',
          message: `${SHARED_REPO_PATHS_ENV} entries must be owner/repository=absolute-path`,
        }),
      );
    }
  });

  it('reads current repository mappings and config afresh through a lazy collaborator', () => {
    let paths = parseSharedRepoPaths('owner/repo=/first');
    const read = vi
      .fn()
      .mockReturnValueOnce({ placement: { rules: [rule('first')] } })
      .mockReturnValueOnce({ placement: { rules: [rule('second')] } });
    const repositoryConfigReader = vi.fn(() => ({ read }));
    const placement = createPlacement({ repositoryConfigReader, repositoryPaths: () => paths });
    expect(placement.getSharedRepoPath(scope())).toBe('/first');
    expect(placement.placementConfig(scope({ repository: 'unmapped' }))).toBeUndefined();
    expect(repositoryConfigReader).not.toHaveBeenCalled();
    expect(placement.placementRules(scope()).map((r) => r.id)).toEqual(['first']);
    paths = parseSharedRepoPaths('owner/repo=/second');
    expect(placement.getSharedRepoPath(scope())).toBe('/second');
    expect(placement.placementRules(scope()).map((r) => r.id)).toEqual(['second']);
    expect(repositoryConfigReader).toHaveBeenCalledTimes(1);
    expect(read.mock.calls).toEqual([['/first'], ['/second']]);
  });

  it('preserves explicit, resolver, repository, attached, and empty-rule precedence', () => {
    const attached = Object.assign(scope(), { placement: { rules: [rule('attached')] } });
    const read = vi.fn(() => ({ placement: { rules: [rule('repository')] } }));
    const placementRulesResolver = vi.fn<() => readonly PlacementRule[] | undefined>(
      () => undefined,
    );
    const placement = makePlacement(
      { repositoryConfigReader: () => ({ read }), placementRulesResolver },
      'owner/repo=/repo',
    );
    expect(placement.placementRules(attached).map((r) => r.id)).toEqual(['repository']);
    placementRulesResolver.mockReturnValue([rule('resolver')]);
    expect(placement.placementRules(attached).map((r) => r.id)).toEqual(['resolver']);
    placementRulesResolver.mockReturnValue([]);
    expect(placement.placementRules(attached)).toEqual([]);
    placement.setScopePlacementRules('scope', [rule('explicit')]);
    expect(placement.placementRules(attached).map((r) => r.id)).toEqual(['explicit']);
    placement.setScopePlacementRules('scope', []);
    expect(placement.placementRules(attached)).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    const policyScope = { ...attached, verificationPolicy: { rules: [rule('mandatory')] } };
    expect(placement.placementRules(policyScope).map((r) => r.id)).toEqual(['mandatory']);
    expect(
      makePlacement({ repositoryConfigReader: () => ({ read: () => ({}) }) }, 'owner/repo=/repo')
        .placementRules(attached)
        .map((r) => r.id),
    ).toEqual(['attached']);
    expect(
      makePlacement()
        .placementRules(attached)
        .map((r) => r.id),
    ).toEqual(['attached']);
    expect(
      makePlacement()
        .placementRules(
          Object.assign(scope(), { config: { placement: { rules: [rule('nested')] } } }),
        )
        .map((r) => r.id),
    ).toEqual(['nested']);
    expect(makePlacement().placementRules(scope())).toEqual([]);
    expect(() =>
      placement.setScopePlacementRules('scope', [rule('invalid', { requireCapabilities: ['qa'] })]),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_BODY' }));
    expect(placement.placementRules(attached)).toEqual([]);
  });

  it('merges scope requirements additively, renames collisions, deduplicates rules and normalizes equal pins', () => {
    const base: PlacementConfig = {
      policyVersion: 'repo-version',
      checks: { test: { ...pin, requiredCapabilities: ['macos', 'macos'] } },
      rules: [rule('same', { requireChecks: ['test'] }), rule('identical')],
    };
    const attached = Object.assign(
      scope({
        verificationPolicy: {
          policyVersion: 'scope-version',
          checks: { test: { ...pin, requiredCapabilities: ['macos'] } },
          rules: [
            rule('same'),
            rule('repo:same', { requireCapabilities: ['scope'] }),
            rule('identical'),
          ],
        },
      }),
      { placement: base },
    );
    const merged = makePlacement().placementConfig(attached)!;
    expect(merged.policyVersion).toBe('scope-version');
    expect(merged.rules.map((r) => r.id)).toEqual([
      'same',
      'repo:same',
      'identical',
      'repo:1:same',
    ]);
    expect(merged.rules.at(-1)?.requireChecks).toEqual(['test']);
    expect(merged.checks?.test?.requiredCapabilities).toEqual(['macos']);
    expect(base.rules[0]?.id).toBe('same');
  });

  it('rejects conflicting pins and preserves scope versus repository validation errors', () => {
    const attached = Object.assign(
      scope({
        verificationPolicy: { rules: [], checks: { test: { ...pin, profileVersion: '2' } } },
      }),
      { placement: { rules: [], checks: { test: pin } } },
    );
    expect(() => makePlacement().placementConfig(attached)).toThrowError(
      expect.objectContaining({ code: 'CONFLICT' }),
    );
    expect(() => validateScopeVerificationPolicy({ rules: 'invalid' })).toThrowError(
      expect.objectContaining({ code: 'BAD_REQUEST' }),
    );
    expect(() =>
      makePlacement().placementConfig(Object.assign(scope(), { placement: { rules: 'invalid' } })),
    ).toThrowError(expect.objectContaining({ code: 'INVALID_BODY' }));
    expect(() =>
      makePlacement().placementConfig(
        scope({
          verificationPolicy: { rules: [rule('invalid', { requireCapabilities: ['qa'] })] },
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'BAD_REQUEST' }));
  });

  it('retains the real repository reader validation and byte bound', () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'shared-placement-')));
    tempPaths.push(repo);
    mkdirSync(join(repo, '.postbox'));
    const path = join(repo, '.postbox', 'crew.yaml');
    const reader = new ProjectConfigService(
      { ...loadConfig({ AUTH_MODE: 'local' }), crewFileMaxBytes: 128 },
      [],
      false,
    );
    const placement = makePlacement({ repositoryConfigReader: () => reader }, `owner/repo=${repo}`);
    writeFileSync(path, 'placement:\n  rules: []\n');
    expect(placement.placementRules(scope())).toEqual([]);
    writeFileSync(path, 'placement:\n  rules: invalid\n');
    expect(() => placement.placementConfig(scope())).toThrowError(
      expect.objectContaining({ code: 'INVALID_BODY' }),
    );
    writeFileSync(path, '#'.repeat(129));
    expect(() => placement.placementConfig(scope())).toThrowError(/128-byte limit/);
  });
});

describe('SharedPlacement admission, task and QA derivation', () => {
  const policyConfig = (): PlacementConfig => ({
    checks: Object.fromEntries(['plan', 'work', 'review', 'qa', 'actual'].map((id) => [id, pin])),
    rules: [
      rule('plan', { match: { labels: ['crew'], roles: ['pm'] }, requireChecks: ['plan'] }),
      rule('work', { match: { paths: ['src/**'], roles: ['dev'] }, requireChecks: ['work'] }),
      rule('review', {
        match: { paths: ['src/**'], roles: ['reviewer'] },
        requireChecks: ['review'],
      }),
      rule('qa-rule', { match: { paths: ['src/**'], roles: ['qa'] }, requireChecks: ['qa'] }),
      rule('actual', { match: { paths: ['native/**'], roles: ['qa'] }, requireChecks: ['actual'] }),
    ],
  });
  const issue = {
    labels: [' Crew ', 'CREW', ''],
    title: 'Update src/main.ts',
    body: 'Implement changes',
  };

  it('pins admission planning requirements and preserves explicit empty verification opt-in', () => {
    const placement = makePlacement();
    const config = policyConfig();
    const admission = placement.planningPlacement(
      Object.assign(scope(), { placement: config }),
      issue,
    );
    expect(admission.issueLabels).toEqual(['crew']);
    expect(admission.planningCapabilities).toEqual(['plan']);
    expect(admission.planningChecks).toEqual(['plan']);
    expect(admission.effectiveVerificationPolicy?.stageChecks).toEqual({
      work: ['work'],
      review: ['review'],
      qa: ['qa'],
    });
    config.rules.length = 0;
    expect(admission.effectiveVerificationPolicy?.rules).toHaveLength(5);
    expect(placement.planningPlacement(scope(), issue).effectiveVerificationPolicy).toBeUndefined();
    expect(
      placement.planningPlacement(scope({ verificationPolicy: { rules: [] } }), issue)
        .effectiveVerificationPolicy,
    ).toBeDefined();
    expect(
      placement.planningPlacement(
        Object.assign(scope(), { placement: { rules: [rule('capability')] } }),
        issue,
      ).effectiveVerificationPolicy,
    ).toBeUndefined();
  });

  it('keeps task requirements additive and uses the pinned policy instead of later rules', () => {
    const placement = makePlacement();
    const run = metadata(
      placement.planningPlacement(scope({ verificationPolicy: policyConfig() }), issue),
    );
    expect(placement.placedTask(run, task(), [rule('changed')])).toEqual({
      paths: ['src/main.ts'],
      capabilities: ['work', 'planner-tag', 'qa'],
      reviewCapabilities: ['review', 'review-tag'],
      workChecks: ['work'],
      reviewChecks: ['review'],
    });
    expect(placement.planningCapabilitiesOf(run)).toEqual(['plan']);
    expect(placement.planningChecksOf(run)).toEqual(['plan']);
    expect(placement.planningCapabilitiesOf(metadata())).toEqual([]);
    expect(placement.planningChecksOf(metadata())).toEqual([]);
    const definition = task();
    const unmatched = placement.placedTask(metadata(), definition, []);
    expect(unmatched.capabilities).toEqual(definition.capabilities);
    expect(unmatched.capabilities).not.toBe(definition.capabilities);
    expect(unmatched.workChecks).toEqual([]);
    const bounded = placement.placedTask(
      metadata({ issueLabels: ['crew'] }),
      task({ capabilities: Array.from({ length: MAX_CAPABILITY_TAGS }, (_, i) => `tag-${i}`) }),
      [rule('mandatory')],
    );
    expect(bounded.capabilities).toHaveLength(MAX_CAPABILITY_TAGS);
    expect(bounded.capabilities[0]).toBe('mandatory');
  });

  it('unions QA requirements monotonically across planned and actual paths and amendments', () => {
    const placement = makePlacement();
    const run = metadata({
      ...placement.planningPlacement(scope({ verificationPolicy: policyConfig() }), issue),
      qaCapabilities: ['existing'],
      qaChecks: ['existing'],
    });
    const rules = run.effectiveVerificationPolicy!.rules;
    placement.unionQaCapabilities(run, rules, ['src/main.ts']);
    placement.unionQaChecks(run, ['src/main.ts']);
    placement.unionQaCapabilities(run, rules, ['native/main.swift']);
    placement.unionQaChecks(run, [], ['native/main.swift']);
    placement.unionQaCapabilities(run, [], []);
    placement.unionQaChecks(run, []);
    expect(placement.qaCapabilitiesOf(run)).toEqual(['existing', 'qa-rule', 'actual']);
    expect(run.qaChecks).toEqual(['existing', 'qa', 'actual']);
    const legacy = metadata();
    placement.unionQaChecks(legacy, ['src/main.ts'], ['native/main.swift']);
    placement.unionQaCapabilities(legacy, [], []);
    expect(legacy.qaChecks).toBeUndefined();
    expect(legacy.qaCapabilities).toBeUndefined();
    expect(placement.qaCapabilitiesOf(legacy)).toEqual([]);
  });

  it('selects planning, task and QA check pins without leaking requirements across stages', () => {
    const placement = makePlacement();
    const run = metadata({
      ...placement.planningPlacement(scope({ verificationPolicy: policyConfig() }), issue),
      qaChecks: ['qa-extra'],
      taskLabels: {
        task: { ...task(), workChecks: ['work-extra'], reviewChecks: ['review-extra'] },
      },
    });
    expect(placement.requiredChecksForStage(run, 'planning')).toEqual(['plan']);
    expect(placement.requiredChecksForStage(run, 'work', 'task')).toEqual(['work-extra', 'work']);
    expect(placement.requiredChecksForStage(run, 'review', 'task')).toEqual([
      'review-extra',
      'review',
    ]);
    expect(placement.requiredChecksForStage(run, 'qa')).toEqual(['qa-extra', 'qa']);
    expect(placement.requiredChecksForStage(metadata(), 'work', 'unknown')).toEqual([]);
  });
});

it('keeps the normally formatted SharedService facade strictly below 6,500 lines', async () => {
  const path = new URL('../../src/services/shared.ts', import.meta.url);
  const source = readFileSync(path, 'utf8');
  const formatted = await format(source, {
    ...(await resolveConfig(path.pathname)),
    filepath: path.pathname,
  });
  expect(source).toBe(formatted);
  expect(formatted.trimEnd().split('\n').length).toBeLessThan(6_500);
});

const tenantId = 'shared:planning-plan';
const now = '2026-12-24T12:00:00.000Z';
const future = '2026-12-24T13:00:00.000Z';
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
interface PlanStatus {
  runId: string;
  ownerNeeded: boolean;
  revision: number;
  taskIds: string[];
}
const amendmentTask = (
  key: string,
  patch: Partial<Coordination.SharedPlanTask> = {},
): Coordination.SharedPlanTask => ({
  key,
  title: `Implement ${key}`,
  description: `Update src/${key}.ts`,
  dependsOn: [],
  substantial: true,
  integration: false,
  role: 'worker',
  capabilities: ['planner-added'],
  reviewCapabilities: ['reviewer-added'],
  ...patch,
});

function amendmentFixture(arbiters: readonly CrossCrewArbiter[] = []) {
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
    requiredChecks: ['test'],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  const credential: Coordination.SharedCredential = {
    id: 'planner',
    audience: 'shared-v1',
    tokenHash: 'token',
    userId: 'user',
    poolId: 'pool',
    scopeIds: ['scope'],
    permissions: ['plan'],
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
  const design: Coordination.SharedDesignAuthorization = {
    receiptId: 'design',
    manifestDigest: 'a'.repeat(64),
    registryRevision: 3,
    scopeId: scope.scopeId,
    runId: 'run',
    designRunId: 'design-run',
    designTaskId: 'design-task',
    designTaskAttempt: 1,
    reviewerMemberId: 'reviewer',
    decision: 'SHIP',
  };
  const session: Coordination.SharedSessionRecord = {
    tenantId,
    scopeId: scope.scopeId,
    sessionId: 'session',
    credentialId: credential.id,
    userId: credential.userId,
    poolId: 'pool',
    actorId: 'actor',
    hostId: 'host',
    agentId: 'agent',
    bootId: 'boot',
    generation: 1,
    roles: ['planner'],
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
    kind: 'planning',
    runId: 'run',
    scopeId: scope.scopeId,
    planningAttempt: 1,
    credentialId: credential.id,
    userId: credential.userId,
    poolId: 'pool',
    hostId: session.hostId,
    agentId: session.agentId,
    sessionId: session.sessionId,
    generation: session.generation,
    memberId: 'planner-member',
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
    designAuthorization: design,
    createdAt: now,
    updatedAt: now,
    invitationMessageId: 'invitation',
  };
  const metadata: SharedRunWithPlacement = {
    tenantId,
    scopeId: scope.scopeId,
    runId: 'run',
    parentIssueId: 'parent',
    planningAttempt: 1,
    planningState: 'claimed',
    projectionState: 'pending',
    taskLabels: {},
    qaCapabilities: ['existing-qa'],
    qaChecks: ['existing-qa-check'],
    memberIdentities: [],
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
    projection: {
      parentIssueNumber: 7,
      tasks: {},
      intents: [
        {
          key: 'dashboard',
          kind: 'dashboard',
          marker: '<!-- dashboard -->',
          state: 'pending',
          generation: 0,
          retries: 0,
          desiredRevision: 0,
          payloadHash: 'a'.repeat(64),
        },
      ],
    },
  };
  const run: CrewRun = {
    id: metadata.runId,
    tenantId,
    brief: 'Implement the approved plan',
    state: 'paused',
    workingContext: { repoPath: 'shared:2', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
    summary: null,
    createdAt: now,
    updatedAt: now,
  };
  store.insertCrewRun(run);
  store.putSharedScope(scope);
  store.putSharedRun(metadata);
  const context = (): SharedRunContext => {
    const current = store.getSharedRun(tenantId, run.id)!;
    return {
      metadata: current,
      scope: store.getSharedScope(tenantId, scope.scopeId)!,
      run: store.getCrewRun(tenantId, run.id)!,
      coordination: current.coordination!,
    };
  };
  const issue: GitHubIssue = {
    id: 'existing',
    number: 8,
    title: 'Existing task',
    body: 'Task details',
    labels: [],
    state: 'open',
    pullRequest: false,
    appCreator: false,
  };
  const github = {
    findIssue: vi.fn(async () => issue),
    parent: vi.fn<() => Promise<GitHubIssue | undefined>>(async () => undefined),
  };
  const config: Coordination.SharedConfiguration = {
    collaborationId: 'planning-plan',
    keyId: 'key',
    replayKey: new Uint8Array(32),
    credentials: [credential],
    verifyRepository: async (repository) => repository,
    github: github as unknown as NonNullable<Coordination.SharedConfiguration['github']>,
    leasePolicy: { noProgressMs: 120_000 },
  };
  const replay: SharedPlanningCollaborators<PlanStatus>['replay'] = (
    currentCredential,
    operation,
    input,
    action,
  ) => {
    const fingerprint = canonicalCrewPayload(input);
    const previous = store.getSharedRequest(
      tenantId,
      currentCredential.id,
      operation,
      input.requestId,
    );
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new PostboxError('CONFLICT', 'request ID reused with changed payload');
      return structuredClone(previous.response) as ReturnType<typeof action>;
    }
    const response = action();
    store.putSharedRequest({
      tenantId,
      credentialId: currentCredential.id,
      operation,
      ...input,
      userId: currentCredential.userId,
      poolId: currentCredential.poolId,
      createdAt: clock.now().toISOString(),
      fingerprint,
      response,
    });
    return response;
  };
  const placement = makePlacement();
  const control = {
    changeNotice: vi.fn(
      (_credential: Coordination.SharedCredential, _context: SharedRunContext, requestId: string) =>
        `notice:${requestId}`,
    ),
    retireInvitation: vi.fn((invitation: Coordination.SharedInvitationRecord, reason: string) => {
      invitation.state = 'retired';
      invitation.retirementReason = reason;
    }),
    notify: vi.fn(),
  };
  const unused = () => {
    throw new Error('unexpected admission-only callback');
  };
  const collaborators = {
    asyncCredential: vi.fn(() => credential),
    scope: () => scope,
    github: () => config.github!,
    authorized: <T>(
      _credential: Coordination.SharedCredential,
      _scopeId: string,
      _operation: Coordination.SharedOperation,
      action: () => T,
    ) => action(),
    replay,
    boundRun: context,
    currentSession: () => session,
    currentAssignment: vi.fn(
      (
        _credential: Coordination.SharedCredential,
        _input: Coordination.SharedPlanInput,
        _kind: 'planning',
      ): SharedAssignmentContext => {
        const current = context();
        return { ...current, session, assignment: current.coordination.assignments[0]! };
      },
    ),
    designAuthorization: vi.fn(() => design),
    planningPlacement: unused,
    placementRules: vi.fn(() => []),
    placedTask: vi.fn((metadata, definition, rules) =>
      placement.placedTask(metadata, definition, rules),
    ),
    unionQaCapabilities: vi.fn((metadata, rules, paths) =>
      placement.unionQaCapabilities(metadata, rules, paths),
    ),
    unionQaChecks: vi.fn((metadata, paths) => placement.unionQaChecks(metadata, paths)),
    currentCandidateAuthority: unused,
    evaluateSessionReadiness: unused,
    held: (current: Coordination.SharedAssignmentRecord) => current.state === 'active',
    dashboard: vi.fn(() => 'Plan dashboard'),
    openQuestion: unused,
    questionBlocks: vi.fn(() => false),
    projectQuestion: unused,
    publishInvitation: vi.fn(),
    control: () => control,
    status: vi.fn(
      (
        _credential: Coordination.SharedCredential,
        input: Coordination.SharedStatusInput,
      ): PlanStatus => ({
        runId: input.runId,
        ownerNeeded: false,
        revision: store.getCrewRevision(tenantId, input.runId),
        taskIds: store.listTasks(input.runId).map((current) => current.id),
      }),
    ),
    refreshReady: vi.fn(),
  } satisfies SharedPlanningCollaborators<PlanStatus>;
  const planning = new SharedPlanning(
    store,
    clock,
    config,
    tenantId,
    { register: unused },
    collaborators,
    arbiters,
  );
  const existing = [
    { id: 'existing-work', key: 'work', dependsOn: [], integration: false },
    { id: 'existing-sibling', key: 'sibling', dependsOn: [], integration: false },
    {
      id: 'existing-integration',
      key: 'integration',
      dependsOn: ['existing-work', 'existing-sibling'],
      integration: true,
    },
  ];
  for (const definition of existing) {
    store.insertTask({
      id: definition.id,
      tenantId,
      crewRunId: run.id,
      description: `Update src/${definition.key}.ts`,
      dependsOn: definition.dependsOn,
      role: 'worker',
      state: 'ready',
      claimedBy: null,
      attempt: 0,
      createdAt: now,
      updatedAt: now,
    });
    metadata.taskLabels[definition.id] = {
      key: definition.key,
      title: definition.key,
      integration: definition.integration,
      capabilities: ['existing-worker'],
      reviewCapabilities: ['existing-reviewer'],
    };
    metadata.projection!.tasks[definition.id] = { substantial: true, marker: definition.id };
  }
  metadata.coordination!.invitations.push({
    messageId: 'sibling-work',
    mailboxActorId: 'coordinator',
    kind: 'work',
    taskId: 'existing-sibling',
    state: 'active',
    eligibilityGeneration: 1,
  });
  store.putSharedRun(metadata);
  function addChange(
    key: string,
    classification: Coordination.SharedBlocker['classification'] = 'in_scope_prerequisite',
    state: Coordination.SharedChangeView['state'] = 'pending',
  ) {
    store.putCrewRecord({
      tenantId,
      crewRunId: run.id,
      kind: 'request',
      key,
      payload: {
        shared: true,
        messageId: `old:${key}`,
        blocker: {
          classification,
          reason: `Resolve ${key}`,
          affectedTaskIds: ['existing-work'],
          evidenceDigest: 'a'.repeat(64),
        } satisfies Coordination.SharedBlocker,
      },
      result: {},
    });
    if (state === 'approved' || state === 'declined')
      store.putCrewRecord({
        tenantId,
        crewRunId: run.id,
        kind: 'decision',
        key: `decision:${key}`,
        payload: { changeRequestId: key, decision: state },
        result: {},
      });
    if (state === 'applied')
      store.putCrewRecord({
        tenantId,
        crewRunId: run.id,
        kind: 'amendment',
        key: `applied:${key}`,
        payload: { changeRequestId: key },
        result: {},
      });
  }
  addChange('change');
  const input: Coordination.SharedChangeAmendInput = {
    contractVersion: '1.0',
    requestId: 'plan',
    correlationId: 'correlation',
    runId: run.id,
    sessionId: session.sessionId,
    generation: session.generation,
    processInstanceId: assignment.processInstanceId,
    expectedRevision: store.getCrewRevision(tenantId, run.id),
    designManifestDigest: design.manifestDigest,
    designReviewReceiptId: design.receiptId,
    expectedDesignRegistryRevision: design.registryRevision,
    planningAttempt: 1,
    assignmentId: assignment.assignmentId,
    token: 'token',
    changeRequestId: 'change',
    newTasks: [amendmentTask('prerequisite')],
    addDependencies: [{ taskId: 'existing-work', dependsOn: ['prerequisite'] }],
    territory: ['src'],
    contracts: ['public-api'],
  };
  return {
    addChange,
    control,
    store,
    clock,
    scope,
    credential,
    principal,
    design,
    metadata,
    run,
    context,
    issue,
    github,
    collaborators,
    planning,
    input,
  };
}

describe('SharedPlanning direct amendment and resumption', () => {
  it('arbitrates the full amended graph with stable existing IDs', async () => {
    const evaluatePlan = vi.fn((_context: CrossCrewPlanContext) => ({ kind: 'allow' as const }));
    const f = amendmentFixture([
      { mode: 'hybrid', evaluatePlan, evaluateEvent: () => ({ kind: 'allow' }) },
    ]);
    const before = f.store.listTasks(f.run.id);
    await f.planning.changeAmend('bearer', f.input, f.principal);
    const tasks = f.store.listTasks(f.run.id);
    const added = tasks.find((task) => !before.some((old) => old.id === task.id))!;
    expect(tasks).toHaveLength(4);
    expect(tasks.find((task) => task.id === 'existing-work')).toMatchObject({
      dependsOn: [added.id],
      state: 'blocked',
    });
    for (const old of before) expect(tasks.some((task) => task.id === old.id)).toBe(true);
    expect(evaluatePlan).toHaveBeenCalledOnce();
    const arbitration = evaluatePlan.mock.calls[0]![0];
    expect(arbitration.plan.tasks.map((task) => task.key).sort()).toEqual([
      'integration',
      'prerequisite',
      'sibling',
      'work',
    ]);
    expect(arbitration.plan.tasks.find((task) => task.key === 'work')!.dependsOn).toEqual([
      'prerequisite',
    ]);
    const local = arbitration.blackboard.entries.find((run) => run.runId === f.run.id)!;
    expect(local.tasks.find((task) => task.key === 'work')).toMatchObject({
      taskId: 'existing-work',
      dependsOn: [added.id],
    });
    expect(local.tasks.find((task) => task.key === 'sibling')!.taskId).toBe('existing-sibling');
  });

  it('only adds pinned worker, reviewer and QA requirements across amendments', async () => {
    const f = amendmentFixture();
    f.metadata.effectiveVerificationPolicy = {
      policyVersion: 'pinned',
      policyDigest: 'a'.repeat(64),
      checks: { work: pin, review: pin, qa: pin },
      stageChecks: { work: [], review: [], qa: [] },
      rules: [
        rule('worker-required', {
          match: { paths: ['src/**'], roles: ['dev'] },
          requireChecks: ['work'],
        }),
        rule('review-required', {
          match: { paths: ['src/**'], roles: ['reviewer'] },
          requireChecks: ['review'],
        }),
        rule('qa-required', { match: { paths: ['src/**'], roles: ['qa'] }, requireChecks: ['qa'] }),
      ],
    };
    f.store.putSharedRun(f.metadata);
    await f.planning.changeAmend('bearer', f.input, f.principal);
    const current = f.store.getSharedRun(tenantId, f.run.id)! as SharedRunWithPlacement;
    const added = Object.values(current.taskLabels).find((label) => label.key === 'prerequisite')!;
    expect(added).toMatchObject({
      capabilities: ['worker-required', 'planner-added'],
      reviewCapabilities: ['review-required', 'reviewer-added'],
      workChecks: ['work'],
      reviewChecks: ['review'],
    });
    expect(current.taskLabels['existing-work']).toEqual(f.metadata.taskLabels['existing-work']);
    expect(current.qaCapabilities).toEqual(['existing-qa', 'qa-required']);
    expect(current.qaChecks).toEqual(['existing-qa-check', 'qa']);
    expect(f.collaborators.placementRules).not.toHaveBeenCalled();
    expect(f.control.notify).toHaveBeenCalledWith(f.scope.scopeId);
  });

  it('replays without remote reads or duplicate graph writes and still checks current design authority', async () => {
    const f = amendmentFixture();
    f.input.newTasks[0]!.existingIssueId = f.issue.id;
    const first = await f.planning.changeAmend('bearer', f.input, f.principal);
    const revision = f.store.getCrewRevision(tenantId, f.run.id);
    const tasks = f.store.listTasks(f.run.id);
    const records = f.store.listCrewRecords(tenantId, f.run.id);
    expect(await f.planning.changeAmend('bearer', f.input, f.principal)).toEqual(first);
    expect(f.github.findIssue).toHaveBeenCalledOnce();
    expect(f.github.parent).toHaveBeenCalledOnce();
    expect(f.store.getCrewRevision(tenantId, f.run.id)).toBe(revision);
    expect(f.store.listTasks(f.run.id)).toEqual(tasks);
    expect(f.store.listCrewRecords(tenantId, f.run.id)).toEqual(records);
    expect(f.control.notify).toHaveBeenCalledOnce();
    f.collaborators.designAuthorization.mockReturnValue({
      ...f.design,
      registryRevision: f.design.registryRevision + 1,
    });
    await expect(f.planning.changeAmend('bearer', f.input, f.principal)).rejects.toMatchObject({
      code: 'DESIGN_NOT_ACCEPTED',
    });
  });

  it('withdraws newly peer-blocked ready work outside the affected amendment while paused', async () => {
    const evaluatePlan: CrossCrewArbiter['evaluatePlan'] = (context) => {
      const terms = {
        dependentRunId: context.runId,
        dependentTaskId: 'existing-sibling',
        upstreamRunId: 'peer',
        gitMode: 'wait_only' as const,
      };
      return {
        kind: 'apply_pact',
        pacts: [
          {
            pactId: 'pact',
            tenantId,
            scopeId: context.scopeId,
            proposerRunId: context.runId,
            targetRunId: 'peer',
            arbiterMode: 'hybrid',
            kind: 'sequence',
            state: 'accepted',
            round: 1,
            expiresAt: future,
            terms: { reason: 'Wait for peer', dependencies: [terms] },
            createdAt: now,
            updatedAt: now,
          },
        ],
        dependencies: [
          {
            ...terms,
            depId: 'dependency',
            tenantId,
            scopeId: context.scopeId,
            state: 'waiting',
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
    };
    const f = amendmentFixture([
      { mode: 'hybrid', evaluatePlan, evaluateEvent: () => ({ kind: 'allow' }) },
    ]);
    f.store.insertCrewRun({ ...f.run, id: 'peer', state: 'executing' });
    f.store.putSharedRun({
      ...f.metadata,
      runId: 'peer',
      parentIssueId: 'peer-parent',
      taskLabels: {},
      coordination: undefined,
    });
    await f.planning.changeAmend('bearer', f.input, f.principal);
    expect(f.store.listTasks(f.run.id).find((task) => task.id === 'existing-sibling')!.state).toBe(
      'blocked',
    );
    expect(f.control.retireInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'sibling-work',
        taskId: 'existing-sibling',
        state: 'retired',
      }),
      'cross-crew dependency added',
    );
    expect(f.store.listCrossCrewDependencies(tenantId, f.scope.scopeId)).toEqual([
      expect.objectContaining({ dependentTaskId: 'existing-sibling', state: 'waiting' }),
    ]);
    expect(f.store.getCrewRun(tenantId, f.run.id)!.state).toBe('paused');
  });

  it.each(
    (['findIssue', 'parent'] as const).flatMap((lookup) =>
      (['credential', 'assignment', 'design'] as const).map((authority) => ({ lookup, authority })),
    ),
  )(
    'rechecks $authority authority after $lookup without replay or graph writes',
    async ({ lookup, authority }) => {
      const f = amendmentFixture();
      f.input.newTasks[0]!.existingIssueId = f.issue.id;
      const revoke = () => {
        const forbidden = () => {
          throw new PostboxError('FORBIDDEN', 'authority revoked');
        };
        if (authority === 'credential')
          f.collaborators.asyncCredential.mockImplementation(forbidden);
        else if (authority === 'assignment')
          f.collaborators.currentAssignment.mockImplementation(forbidden);
        else
          f.collaborators.designAuthorization.mockReturnValue({
            ...f.design,
            registryRevision: f.design.registryRevision + 1,
          });
      };
      if (lookup === 'findIssue')
        f.github.findIssue.mockImplementation(async () => {
          revoke();
          return f.issue;
        });
      else
        f.github.parent.mockImplementation(async () => {
          revoke();
          return undefined;
        });
      const revision = f.store.getCrewRevision(tenantId, f.run.id);
      const tasks = f.store.listTasks(f.run.id);
      const records = f.store.listCrewRecords(tenantId, f.run.id);
      const metadata = f.store.getSharedRun(tenantId, f.run.id);
      await expect(f.planning.changeAmend('bearer', f.input, f.principal)).rejects.toMatchObject({
        code: authority === 'design' ? 'DESIGN_NOT_ACCEPTED' : 'FORBIDDEN',
      });
      expect(f.store.getCrewRevision(tenantId, f.run.id)).toBe(revision);
      expect(f.store.listTasks(f.run.id)).toEqual(tasks);
      expect(f.store.listCrewRecords(tenantId, f.run.id)).toEqual(records);
      expect(f.store.getSharedRun(tenantId, f.run.id)).toEqual(metadata);
      expect(
        f.store.getSharedRequest(tenantId, f.credential.id, 'change_amend', f.input.requestId),
      ).toBeUndefined();
      expect(f.control.notify).not.toHaveBeenCalled();
    },
  );

  it('retires pending control messages and republishes only actionable changes with a retirement ledger', () => {
    const f = amendmentFixture();
    f.addChange('approved', 'owner_decision', 'approved');
    f.addChange('declined', 'in_scope_prerequisite', 'declined');
    f.addChange('applied', 'in_scope_prerequisite', 'applied');
    f.addChange('pending-operator', 'owner_decision', 'pending');
    f.metadata.planningAttempt = 2;
    f.store.putSharedRun(f.metadata);
    for (const [key, sharedControl] of [
      ['retry', true],
      ['unrelated', false],
    ] as const) {
      f.store.putCrewRecord({
        tenantId,
        crewRunId: f.run.id,
        kind: 'retry',
        key,
        payload: {
          shared: true,
          sharedControl,
          messageId: `old:${key}`,
          changeRequestId: 'change',
          planningAttempt: 1,
        },
        result: {},
      });
    }
    for (const [index, key] of [
      'change',
      'approved',
      'declined',
      'applied',
      'pending-operator',
      'retry',
      'unrelated',
    ].entries()) {
      f.store.insertDelivery({
        id: `delivery:${key}`,
        tenantId,
        messageId: `old:${key}`,
        recipientActorId: 'coordinator',
        state: index === 1 ? 'acknowledged' : 'pending',
        createdAt: now,
        ackedAt: null,
      });
    }
    const acknowledged = f.store.getDeliveryForMessageAndRecipient(
      tenantId,
      'old:approved',
      'coordinator',
    );
    expect(f.planning.controlNotices(f.run.id).map((notice) => notice.messageId)).toEqual([
      'old:change',
      'old:approved',
      'old:declined',
      'old:applied',
      'old:pending-operator',
      'old:retry',
    ]);
    f.planning.resumePlanning(
      f.credential,
      f.context(),
      'resume-correlation',
      'recover',
      'operator resumed planning',
    );
    expect(f.collaborators.publishInvitation).toHaveBeenCalledWith(
      f.credential,
      expect.objectContaining({ run: expect.objectContaining({ id: f.run.id }) }),
      'planning',
      'resume-correlation',
      'recover',
    );
    expect(f.collaborators.publishInvitation.mock.invocationCallOrder[0]).toBeLessThan(
      f.control.changeNotice.mock.invocationCallOrder[0]!,
    );
    expect(
      f.control.changeNotice.mock.calls.map((call) => call[1].metadata.planningAttempt),
    ).toEqual([2, 2]);
    expect(f.control.changeNotice.mock.calls.map((call) => call[2])).toEqual([
      'change',
      'approved',
    ]);
    expect(
      f.store.getDeliveryForMessageAndRecipient(tenantId, 'old:change', 'coordinator')!.state,
    ).toBe('aged_out');
    expect(
      f.store.getDeliveryForMessageAndRecipient(tenantId, 'old:approved', 'coordinator'),
    ).toEqual(acknowledged);
    expect(
      f.store.getDeliveryForMessageAndRecipient(tenantId, 'old:retry', 'coordinator')!.state,
    ).toBe('aged_out');
    expect(
      f.store.getDeliveryForMessageAndRecipient(tenantId, 'old:unrelated', 'coordinator')!.state,
    ).toBe('pending');
    const retries = f.store
      .listCrewRecords(tenantId, f.run.id)
      .filter(
        (record) => record.kind === 'retry' && record.key !== 'retry' && record.key !== 'unrelated',
      );
    expect(retries).toHaveLength(2);
    expect(retries.map((record) => record.payload.planningAttempt)).toEqual([2, 2]);
    expect(retries.map((record) => record.payload)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          shared: true,
          sharedControl: true,
          changeRequestId: 'change',
          messageId: 'notice:change',
          planningAttempt: 2,
          retirementReason: 'operator resumed planning',
          retiredControlMessages: [
            'old:change',
            'old:declined',
            'old:applied',
            'old:pending-operator',
            'old:retry',
          ],
        }),
      ]),
    );
  });
});
