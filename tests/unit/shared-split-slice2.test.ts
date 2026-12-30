import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { format, resolveConfig } from 'prettier';
import type { GitHubIssue } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import type {
  CrossCrewArbiter,
  CrossCrewPlanContext,
  CrossCrewDependencyTerms,
  ArbiterDirective,
  CrossCrewDependency,
} from '../../src/domain/cross-crew';
import { PostboxError } from '../../src/domain/errors';
import type * as Coordination from '../../src/domain/shared';
import {
  type SharedPlanTask,
  type SharedScopeRecord,
  VERIFICATION_JOBS_PROTOCOL_V1,
  type SharedAssignmentRecord,
  type SharedConfiguration,
  type SharedCredential,
  type SharedGrantRecord,
  type SharedInvitationRecord,
  type SharedSessionRecord,
  type SharedReadinessCheckHistory,
  type SharedVerificationReadinessOffer,
  type SharedRunRecord,
  type SharedVerificationGrant,
  normalizeSharedRole,
} from '../../src/domain/shared';
import type { CrewRun, Task } from '../../src/domain/types';
import type {
  SharedAssignmentContext,
  SharedRunContext,
  SharedRunWithPlacement,
  SharedReconcileContext,
} from '../../src/services/shared/shared-context';
import {
  SharedPlanning,
  type SharedPlanningCollaborators,
  declarationView,
  isCrossCrewDecision,
} from '../../src/services/shared/shared-planning';
import { MemoryStore } from '../../src/store/memory';
import { canonicalCrewPayload, type Store } from '../../src/store/store';
import { loadConfig } from '../../src/config/config';
import {
  MAX_CAPABILITY_TAGS,
  type PlacementConfig,
  type PlacementRule,
  type VerificationStage,
} from '../../src/domain/placement-rules';
import { ProjectConfigService } from '../../src/services/project-config';
import {
  parseSharedRepoPaths as publicParseSharedRepoPaths,
  SHARED_REPO_PATHS_ENV as publicSharedRepoPathsEnv,
} from '../../src/services/shared';
import {
  SharedPlacement,
  SHARED_REPO_PATHS_ENV,
  parseSharedRepoPaths,
  validateScopeVerificationPolicy,
  type SharedPlacementCollaborators,
  advanceReadinessHistory,
  fenceReadinessHistory,
  mergeReadinessBoundaryAtMs,
  mergeReadinessHistories,
} from '../../src/services/shared/shared-placement';
import {
  MAX_READINESS_CLOCK_SKEW_MS,
  MAX_READINESS_TTL_MS,
} from '../../src/domain/verification-eligibility';
import { ActorService } from '../../src/services/actors';
import { sharedServiceAccess } from '../../src/services/shared-access';
import {
  AutomaticAdmissionConflict,
  AutomaticParentIneligible,
} from '../../src/services/shared-reconcile';
import { HybridPeerArbiter } from '../../src/services/cross-crew';
import {
  SharedProjection,
  type SharedProjectionCollaborators,
} from '../../src/services/shared/shared-projection';
import { createHash } from 'node:crypto';
import {
  SharedQuestions,
  type SharedQuestionsCollaborators,
} from '../../src/services/shared/shared-questions';
import { deliverVerifiedPullRequest } from '../../src/services/shared-qa-pr';

// Direct coverage for the slice-2 placement, planning, projection, and question collaborators.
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
    {
      getCrewRun: unused,
      listSharedSessions: unused,
      listTasks: unused,
      getTask: unused,
      listCrossCrewDependencies: unused,
      getRunGitState: unused,
    },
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

describe('SharedPlacement live eligibility', () => {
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
      listCrossCrewDependencies: vi.fn(() => []),
      getRunGitState: vi.fn(() => undefined),
    } satisfies Pick<
      Store,
      | 'getCrewRun'
      | 'listSharedSessions'
      | 'listTasks'
      | 'getTask'
      | 'listCrossCrewDependencies'
      | 'getRunGitState'
    >;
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
      expect(
        f.placement.verificationReadinessWaits(f.metadata, f.scope)[0]!.onlineHostsChecked,
      ).toBe(0);
      delete f.metadata.coordination!.replacementWorkspaces;
      f.collaborators.currentSession.mockImplementation(() => {
        throw new PostboxError('STALE_ASSIGNMENT', 'superseded');
      });
      expect(
        f.placement.verificationReadinessWaits(f.metadata, f.scope)[0]!.onlineHostsChecked,
      ).toBe(0);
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
});

describe('SharedPlacement readiness history', () => {
  const tenantId = 'shared:test';
  const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  const iso = (ms: number) => new Date(ms).toISOString();
  const capabilities = ['linux', 'native'];
  const offer = (
    patch: Partial<SharedVerificationReadinessOffer> = {},
  ): SharedVerificationReadinessOffer => ({
    scopeId: 'scope',
    checkId: 'test',
    profileVersion: '1',
    profileDigest: 'a'.repeat(64),
    inputsDigest: 'b'.repeat(64),
    requiredCapabilities: [...capabilities],
    probedAt: iso(nowMs - 1_000),
    expiresAt: iso(nowMs + 60_000),
    probeDigest: 'c'.repeat(64),
    ...patch,
  });

  function fixture() {
    const credential: SharedCredential = {
      id: 'credential',
      audience: 'shared-v1',
      tokenHash: 'token-hash',
      userId: 'user',
      poolId: 'pool',
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [{ installationId: '1', repositoryId: '2' }],
      roles: ['worker'],
      capabilities: [...capabilities],
      workspaces: [],
      maxConcurrent: 1,
      expiresAt: iso(nowMs + 60_000),
      revokedAt: null,
    };
    const grant: SharedGrantRecord = {
      tenantId,
      scopeId: 'scope',
      poolId: 'pool',
      ownerUserId: 'user',
      roles: ['worker'],
      capabilities: [...capabilities],
      workspaces: [],
      maxConcurrent: 1,
      enabled: true,
      revision: 1,
      createdAt: iso(nowMs),
      updatedAt: iso(nowMs),
    };
    const pin = {
      profileVersion: '1',
      profileDigest: 'a'.repeat(64),
      inputsDigest: 'b'.repeat(64),
      requiredCapabilities: [...capabilities],
    };
    const scope: SharedScopeRecord = {
      tenantId,
      scopeId: 'scope',
      installationId: '1',
      repositoryId: '2',
      owner: 'owner',
      repository: 'repository',
      integrationId: 'integration',
      eligibleLabel: 'crew',
      allowedPoolIds: ['pool'],
      plannerPoolIds: [],
      requiredChecks: [],
      maxConcurrent: 1,
      enabled: true,
      acceptedDesignReceiptId: 'design',
      revision: 1,
      createdAt: iso(nowMs),
      updatedAt: iso(nowMs),
      verificationPolicy: { rules: [], checks: { test: pin, lint: pin } },
    };
    const config: SharedConfiguration = {
      collaborationId: 'test',
      keyId: 'key',
      replayKey: new Uint8Array(32),
      credentials: [credential],
      verifyRepository: async (repository) => repository,
    };
    const unused = () => {
      throw new Error('readiness validation must not call orchestration');
    };
    const placement = new SharedPlacement(
      {
        getCrewRun: vi.fn(() => undefined),
        listSharedSessions: vi.fn(() => []),
        listTasks: vi.fn(() => []),
        getTask: vi.fn(() => undefined),
        listCrossCrewDependencies: unused,
        getRunGitState: unused,
      },
      new FakeClock(new Date(nowMs)),
      config,
      tenantId,
      {
        repositoryPaths: () => new Map(),
        repositoryConfigReader: unused,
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
      },
    );
    const validate = (
      offers: SharedVerificationReadinessOffer[] | undefined,
      history?: Record<string, SharedReadinessCheckHistory>,
      boundary?: number,
      context: { kind: 'register' | 'heartbeat'; sessionId?: string; generation: number } = {
        kind: 'register',
        generation: 1,
      },
      atMs = nowMs,
      sessionCapabilities = capabilities,
    ) =>
      placement.validateReadinessOffers(
        credential,
        grant,
        scope,
        sessionCapabilities,
        offers,
        history,
        boundary,
        context,
        atMs,
      );
    return { placement, credential, grant, scope, validate };
  }

  const session = (patch: Partial<SharedSessionRecord>): SharedSessionRecord => ({
    tenantId,
    scopeId: 'scope',
    actorId: 'actor',
    sessionId: 'session',
    credentialId: 'credential',
    userId: 'user',
    poolId: 'pool',
    hostId: 'host',
    agentId: 'agent',
    bootId: 'boot',
    generation: 1,
    roles: ['worker'],
    capabilities: [...capabilities],
    workspaceIds: [],
    maxConcurrent: 1,
    runnerType: 'cli',
    provider: 'test',
    expiresAt: iso(nowMs + 60_000),
    status: 'active',
    activity: 'idle',
    createdAt: iso(nowMs),
    updatedAt: iso(nowMs),
    ...patch,
  });

  describe('SharedPlacement readiness offer validation', () => {
    it('preserves absent and empty snapshots and normalizes check and capability order', () => {
      const { validate } = fixture();
      expect(validate(undefined)).toBeUndefined();
      expect(validate([])).toEqual([]);
      const raw = offer({ requiredCapabilities: ['native', 'linux', 'linux'] });
      const normalized = validate([raw, offer({ checkId: 'lint' })]);
      expect(normalized?.map((entry) => entry.checkId)).toEqual(['lint', 'test']);
      expect(normalized?.[1]?.requiredCapabilities).toEqual(['linux', 'native']);
      expect(raw.requiredCapabilities).toEqual(['native', 'linux', 'linux']);
      expect(() => validate([offer(), offer()])).toThrowError(/duplicate readiness/);
    });

    it.each([
      ['expired', { expiresAt: iso(nowMs) }],
      ['future probe', { probedAt: iso(nowMs + MAX_READINESS_CLOCK_SKEW_MS + 1) }],
      ['excessive TTL', { expiresAt: iso(nowMs - 1_000 + MAX_READINESS_TTL_MS + 1) }],
      ['reversed timestamps', { expiresAt: iso(nowMs - 2_000) }],
      ['non-ISO timestamp', { probedAt: '2026-12-24' }],
    ])('rejects %s offers', (_name, patch) => {
      expect(() => fixture().validate([offer(patch)])).toThrowError(
        expect.objectContaining({ code: 'BAD_REQUEST' }),
      );
    });

    it.each(['session', 'grant', 'credential'] as const)(
      'requires capabilities in the %s authority',
      (authority) => {
        const { validate, grant, credential } = fixture();
        if (authority === 'grant') grant.capabilities = ['linux'];
        if (authority === 'credential') credential.capabilities = ['linux'];
        expect(() =>
          validate(
            [offer()],
            undefined,
            undefined,
            undefined,
            nowMs,
            authority === 'session' ? ['linux'] : capabilities,
          ),
        ).toThrowError(expect.objectContaining({ code: 'FORBIDDEN' }));
      },
    );

    it.each([
      ['foreign scope', { scopeId: 'another-scope' }],
      ['unknown check', { checkId: 'unknown' }],
      ['profile version', { profileVersion: '2' }],
      ['profile digest', { profileDigest: 'd'.repeat(64) }],
      ['inputs digest', { inputsDigest: 'd'.repeat(64) }],
      ['capability pin', { requiredCapabilities: ['linux'] }],
      ['reserved capability', { requiredCapabilities: ['qa'] }],
    ])('rejects offers outside the approved %s', (_name, patch) => {
      expect(() => fixture().validate([offer(patch)])).toThrowError(
        expect.objectContaining({ code: 'FORBIDDEN' }),
      );
    });

    it('accepts an identical heartbeat keepalive but rejects changed payload or generation replay', () => {
      const { validate } = fixture();
      const accepted = validate([offer()])!;
      const history = advanceReadinessHistory(undefined, accepted, 'session', 1, nowMs, 'register');
      const context = { kind: 'heartbeat' as const, sessionId: 'session', generation: 1 };
      expect(validate(accepted, history, nowMs, context)).toEqual(accepted);
      const next = advanceReadinessHistory(history, accepted, 'session', 1, nowMs + 1, 'heartbeat');
      expect(next).toEqual(history);
      expect(next?.test?.seenProbeDigests).not.toBe(history?.test?.seenProbeDigests);
      expect(() =>
        validate([offer({ expiresAt: iso(nowMs + 70_000) })], history, undefined, context),
      ).toThrowError(/changed payload/);
      expect(() =>
        validate(accepted, history, undefined, { ...context, generation: 2 }),
      ).toThrowError(/already used or withdrawn/);
      expect(() =>
        validate(accepted, history, undefined, { kind: 'register', generation: 2 }),
      ).toThrowError(/already used or withdrawn/);
    });

    it('withdraws omitted offers and requires a fresh probe after withdrawal and snapshot boundary', () => {
      const { validate } = fixture();
      const history = advanceReadinessHistory(
        undefined,
        [offer()],
        'session',
        1,
        nowMs,
        'register',
      );
      const withdrawn = advanceReadinessHistory(history, [], 'session', 1, nowMs, 'heartbeat');
      expect(withdrawn?.test).toEqual({
        lastProbedAtMs: nowMs - 1_000,
        withdrawnAtMs: nowMs,
        seenProbeDigests: [offer().probeDigest],
      });
      const context = { kind: 'heartbeat' as const, sessionId: 'session', generation: 1 };
      expect(() => validate([offer()], withdrawn, undefined, context)).toThrowError(
        /already used or withdrawn/,
      );
      const newDigest = 'd'.repeat(64);
      expect(() =>
        validate(
          [offer({ probeDigest: newDigest, probedAt: iso(nowMs) })],
          withdrawn,
          undefined,
          context,
        ),
      ).toThrowError(/after withdrawal/);
      expect(() =>
        validate(
          [offer({ probeDigest: newDigest, probedAt: iso(nowMs) })],
          undefined,
          nowMs,
          context,
        ),
      ).toThrowError(/after the latest snapshot/);
      const fresh = offer({ probeDigest: newDigest, probedAt: iso(nowMs + 1) });
      expect(validate([fresh], withdrawn, nowMs, context, nowMs + 1)).toEqual([fresh]);
      const advanced = advanceReadinessHistory(
        withdrawn,
        [fresh],
        'session',
        1,
        nowMs + 1,
        'heartbeat',
      );
      expect(advanced?.test?.withdrawnAtMs).toBeUndefined();
      expect(advanced?.test?.seenProbeDigests).toEqual([offer().probeDigest, newDigest]);
      expect(history?.test?.activeProbeDigest).toBe(offer().probeDigest);
    });
  });

  describe('SharedPlacement readiness history helpers', () => {
    it('fences active history on restart while preserving existing later boundaries and replay digests', () => {
      const history = advanceReadinessHistory(
        undefined,
        [offer()],
        'session',
        1,
        nowMs,
        'register',
      )!;
      history.test!.withdrawnAtMs = nowMs + 10;
      const before = structuredClone(history);
      const fenced = fenceReadinessHistory(history, nowMs);
      expect(fenced?.test).toEqual({
        lastProbedAtMs: nowMs - 1_000,
        withdrawnAtMs: nowMs + 10,
        seenProbeDigests: [offer().probeDigest],
      });
      expect(history).toEqual(before);
      expect(fenced?.test?.seenProbeDigests).not.toBe(history.test?.seenProbeDigests);
      expect(fenceReadinessHistory(undefined, nowMs)).toBeUndefined();
      expect(fenceReadinessHistory({}, nowMs)).toBeUndefined();
      expect(
        advanceReadinessHistory(undefined, undefined, 'session', 1, nowMs, 'register'),
      ).toBeUndefined();
    });

    it('merges scope histories in generation order and retains the greatest probe and withdrawal times', () => {
      const first = session({
        generation: 1,
        readinessBoundaryAtMs: nowMs,
        readinessHistory: {
          test: {
            lastProbedAtMs: nowMs - 100,
            withdrawnAtMs: nowMs + 10,
            activeProbeDigest: 'first',
            activeSessionId: 'first-session',
            activeGeneration: 1,
            activeOfferFingerprint: 'first-offer',
            seenProbeDigests: ['first', 'overlap'],
          },
        },
      });
      const second = session({
        generation: 2,
        readinessBoundaryAtMs: nowMs + 5,
        readinessHistory: {
          test: {
            lastProbedAtMs: nowMs - 200,
            withdrawnAtMs: nowMs,
            seenProbeDigests: ['overlap', 'second'],
          },
        },
      });
      const unrelated = session({
        scopeId: 'other',
        readinessBoundaryAtMs: nowMs + 100,
        readinessHistory: { test: { lastProbedAtMs: nowMs + 100, seenProbeDigests: ['foreign'] } },
      });
      const sessions = [second, unrelated, first];
      const before = structuredClone(sessions);
      expect(mergeReadinessBoundaryAtMs(sessions, 'scope')).toBe(nowMs + 5);
      expect(mergeReadinessHistories(sessions, 'scope')).toEqual({
        test: {
          lastProbedAtMs: nowMs - 100,
          withdrawnAtMs: nowMs + 10,
          seenProbeDigests: ['first', 'overlap', 'second'],
        },
      });
      expect(sessions).toEqual(before);
      expect(mergeReadinessHistories(sessions, 'absent')).toBeUndefined();
      expect(mergeReadinessBoundaryAtMs(sessions, 'absent')).toBeUndefined();
    });

    it('bounds replay history to the most recent 64 unique digests', () => {
      let history: Record<string, SharedReadinessCheckHistory> | undefined;
      for (let index = 0; index < 70; index += 1) {
        history = advanceReadinessHistory(
          history,
          [offer({ probeDigest: `probe-${index}`, probedAt: iso(nowMs + index) })],
          'session',
          1,
          nowMs + index,
          'heartbeat',
        );
      }
      expect(history?.test?.seenProbeDigests).toEqual(
        Array.from({ length: 64 }, (_, index) => `probe-${index + 6}`),
      );
      const merged = mergeReadinessHistories(
        [
          session({ readinessHistory: history }),
          session({
            generation: 2,
            readinessHistory: {
              test: { lastProbedAtMs: nowMs + 100, seenProbeDigests: ['probe-10', 'last'] },
            },
          }),
        ],
        'scope',
      );
      expect(merged?.test?.seenProbeDigests).toHaveLength(64);
      expect(merged?.test?.seenProbeDigests.slice(-2)).toEqual(['probe-10', 'last']);
      expect(new Set(merged?.test?.seenProbeDigests).size).toBe(64);
    });
  });
});

describe('SharedPlacement split eligibility', () => {
  const tenantId = 'shared:placement';
  const now = '2026-12-24T12:00:00.000Z';
  const future = '2026-12-24T13:00:00.000Z';
  const profileDigest = 'a'.repeat(64);
  const inputsDigest = 'b'.repeat(64);
  const checkId = 'test';
  const pin = { profileVersion: '1', profileDigest, inputsDigest, requiredCapabilities: ['test'] };

  function offer(): SharedVerificationReadinessOffer {
    return {
      scopeId: 'scope',
      checkId,
      ...pin,
      requiredCapabilities: ['test'],
      probedAt: '2026-12-24T11:59:59.000Z',
      expiresAt: '2026-12-24T12:01:00.000Z',
      probeDigest: 'c'.repeat(64),
    };
  }

  function verificationGrant(): SharedVerificationGrant {
    return {
      enabled: true,
      stages: ['work', 'review', 'qa'],
      checkIds: [checkId],
      profileDigests: [profileDigest],
      allowBundleRead: true,
      allowBundleUpload: true,
    };
  }

  function harness() {
    const clock = new FakeClock(new Date(now));
    const scope: SharedScopeRecord = {
      tenantId,
      scopeId: 'scope',
      installationId: 'installation',
      repositoryId: 'repository',
      owner: 'owner',
      repository: 'repository',
      integrationId: 'integration',
      eligibleLabel: 'crew',
      allowedPoolIds: ['primary', 'verifier'],
      plannerPoolIds: [],
      requiredChecks: [],
      maxConcurrent: 2,
      enabled: true,
      acceptedDesignReceiptId: 'design',
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    const workspace = {
      id: 'workspace',
      repositoryId: 'repository',
      isolation: 'isolated' as const,
    };
    const credential = (id: string): SharedCredential => ({
      id,
      audience: 'shared-v1',
      tokenHash: 'token-hash',
      userId: id,
      poolId: id,
      scopeIds: ['scope'],
      permissions: ['contribute'],
      repositories: [{ installationId: 'installation', repositoryId: 'repository' }],
      roles: id === 'primary' ? ['worker', 'reviewer', 'qa'] : [],
      capabilities: ['test'],
      workspaces: [{ ...workspace }],
      maxConcurrent: 1,
      expiresAt: future,
      revokedAt: null,
      verificationGrant: verificationGrant(),
    });
    const primaryCredential = credential('primary');
    const verifierCredential = credential('verifier');
    const grant = (authority: SharedCredential): SharedGrantRecord => ({
      tenantId,
      ownerUserId: authority.userId,
      scopeId: 'scope',
      poolId: authority.poolId!,
      roles: [...authority.roles],
      capabilities: [...authority.capabilities],
      workspaces: [{ ...workspace }],
      maxConcurrent: 1,
      enabled: true,
      verificationGrant: verificationGrant(),
      revision: 1,
      createdAt: now,
      updatedAt: now,
    });
    const primaryGrant = grant(primaryCredential);
    const verifierGrant = grant(verifierCredential);
    const session = (authority: SharedCredential): SharedSessionRecord => ({
      tenantId,
      scopeId: 'scope',
      actorId: authority.id,
      sessionId: authority.id,
      credentialId: authority.id,
      userId: authority.userId,
      poolId: authority.poolId!,
      hostId: authority.id,
      agentId: authority.id,
      bootId: 'boot',
      generation: 1,
      roles: [...authority.roles],
      capabilities: [...authority.capabilities],
      workspaceIds: ['workspace'],
      maxConcurrent: 1,
      runnerType: 'cli',
      provider: 'test',
      expiresAt: future,
      status: 'active',
      activity: 'ready',
      protocolCapabilities: [VERIFICATION_JOBS_PROTOCOL_V1],
      readiness: authority.id === 'verifier' ? [offer()] : [],
      readinessBinding: { sessionId: authority.id, generation: 1 },
      createdAt: now,
      updatedAt: now,
    });
    const primary = session(primaryCredential);
    const verifier = session(verifierCredential);
    const sessions = [primary, verifier];
    const config: SharedConfiguration = {
      collaborationId: 'placement',
      keyId: 'key',
      replayKey: new Uint8Array(32),
      credentials: [primaryCredential, verifierCredential],
      verifyRepository: async (identity) => identity,
      approvedProfileManifests: [
        {
          checkId,
          ...pin,
          inputs: {},
          requiredCapabilities: ['test'],
          resourceBounds: {
            timeoutMs: 1000,
            memoryMb: 128,
            cpus: 1,
            pidsLimit: 16,
            maxOutputBytes: 1024,
          },
          isolation: {
            network: 'none',
            readOnlyInput: true,
            scratchMode: 'disposable_outside_checkout',
            noGitMetadata: true,
            noHostCredentials: true,
            sandboxBoundary: 'sandbox',
          },
          expectedEvidence: [],
          probeRef: 'probe',
          executorRef: 'executor',
        },
      ],
      verifierKeys: [
        {
          keyId: 'verifier-key',
          publicKey: 'unused-by-placement',
          tenantId,
          scopeId: 'scope',
          poolId: 'verifier',
          hostId: 'verifier',
          allowedProfileDigests: [profileDigest],
          allowedSandboxBoundaryIds: ['sandbox'],
          expiresAt: future,
          revokedAt: null,
        },
      ],
    };
    const metadata: SharedRunRecord = {
      tenantId,
      scopeId: 'scope',
      runId: 'run',
      parentIssueId: 'issue',
      planningAttempt: 0,
      planningState: 'planned',
      projectionState: 'confirmed',
      taskLabels: {},
      memberIdentities: [],
      effectiveVerificationPolicy: {
        policyVersion: '1',
        policyDigest: 'd'.repeat(64),
        rules: [],
        checks: { test: { ...pin, requiredCapabilities: ['test'] } },
        stageChecks: { work: ['test'], review: ['test'], qa: ['test'] },
      },
    };
    const currentSession = vi.fn(
      (authority: SharedCredential, scopeId: string, sessionId: string, generation: number) => {
        const current = sessions.find((entry) => entry.sessionId === sessionId);
        if (
          !current ||
          current.credentialId !== authority.id ||
          current.scopeId !== scopeId ||
          current.generation !== generation
        ) {
          throw new PostboxError('STALE_ASSIGNMENT', 'stale session');
        }
        return current;
      },
    );
    const placement = new SharedPlacement(
      {
        getCrewRun: vi.fn(),
        getTask: vi.fn(),
        listTasks: () => [],
        listSharedSessions: () => sessions,
        listCrossCrewDependencies: () => [],
        getRunGitState: () => undefined,
      },
      clock,
      config,
      tenantId,
      {
        repositoryPaths: () => new Map(),
        repositoryConfigReader: () => ({ read: () => ({}) }),
        currentSession,
        grant: (authority) => {
          const current = authority.id === 'primary' ? primaryGrant : verifierGrant;
          if (!current.enabled) throw new PostboxError('FORBIDDEN', 'grant disabled');
          return current;
        },
        held: () => false,
        leaseExpired: () => false,
        questionBlocks: () => false,
        prerequisites: () => true,
        accepted: () => false,
        outcomeFor: () => undefined,
        workspaceKey: (kind, taskId) => `${kind}:${taskId ?? ''}`,
        independentQa: () => true,
        waitingCandidateBaseContext: () => {
          throw new Error('waiting candidate is not used by split eligibility');
        },
      },
    );
    const evaluate = (stage: VerificationStage, checks = ['test'], workspacePin?: string) => {
      const args = [
        scope,
        metadata,
        checks,
        primary,
        primaryCredential,
        workspacePin,
        clock.now().getTime(),
      ] as const;
      if (stage === 'work') return placement.canSatisfyWorkSplitEligibility(...args);
      if (stage === 'review') return placement.canSatisfyReviewSplitEligibility(...args);
      return placement.canSatisfyQaSplitEligibility(...args);
    };
    return {
      placement,
      evaluate,
      clock,
      metadata,
      scope,
      config,
      primary,
      primaryCredential,
      primaryGrant,
      verifier,
      verifierCredential,
      verifierGrant,
      sessions,
      currentSession,
    };
  }

  type Fixture = ReturnType<typeof harness>;

  describe.each(['work', 'review', 'qa'] as const)(
    'SharedPlacement %s split eligibility',
    (stage) => {
      it('accepts a separate live verifier with approved readiness, grants, manifest, and key', () => {
        const h = harness();
        expect(h.evaluate(stage, ['test'], 'workspace')).toBe(true);
        expect(h.currentSession).toHaveBeenCalledWith(h.primaryCredential, 'scope', 'primary', 1);
        expect(h.currentSession).toHaveBeenCalledWith(h.verifierCredential, 'scope', 'verifier', 1);
      });

      it('accepts locally covered checks without an alternate manifest or key', () => {
        const h = harness();
        h.primary.readiness = [offer()];
        h.sessions.splice(1);
        h.config.approvedProfileManifests = [];
        h.config.verifierKeys = [];
        expect(h.evaluate(stage)).toBe(true);
      });

      it('requires every check to be configured and covered', () => {
        const h = harness();
        expect(h.evaluate(stage, ['test', 'unknown'])).toBe(false);
        h.metadata.effectiveVerificationPolicy!.checks.uncovered = { ...pin };
        expect(h.evaluate(stage, ['test', 'uncovered'])).toBe(false);
      });

      it.each<[string, (h: Fixture) => void]>([
        ['missing primary protocol', (h) => (h.primary.protocolCapabilities = [])],
        ['stale primary generation', (h) => (h.sessions[0] = { ...h.primary, generation: 2 })],
        ['revoked primary credential', (h) => (h.primaryCredential.revokedAt = now)],
        ['disabled primary grant', (h) => (h.primaryGrant.enabled = false)],
        ['missing primary role', (h) => (h.primary.roles = [])],
        ['missing credential role', (h) => (h.primaryCredential.roles = [])],
        ['missing grant role', (h) => (h.primaryGrant.roles = [])],
        ['missing alternate protocol', (h) => (h.verifier.protocolCapabilities = [])],
        ['fenced alternate', (h) => (h.verifier.status = 'fenced')],
        ['draining alternate', (h) => (h.verifier.activity = 'draining')],
        ['expired alternate session', (h) => (h.verifier.expiresAt = now)],
        ['revoked alternate credential', (h) => (h.verifierCredential.revokedAt = now)],
        ['expired alternate credential', (h) => (h.verifierCredential.expiresAt = now)],
        ['disabled alternate grant', (h) => (h.verifierGrant.enabled = false)],
        ['withdrawn alternate offer', (h) => (h.verifier.readiness = [])],
        ['expired alternate offer', (h) => (h.verifier.readiness![0]!.expiresAt = now)],
        ['stale readiness generation', (h) => (h.verifier.readinessBinding!.generation = 2)],
        ['missing alternate session capability', (h) => (h.verifier.capabilities = [])],
        [
          'missing alternate credential capability',
          (h) => (h.verifierCredential.capabilities = []),
        ],
        ['missing alternate grant capability', (h) => (h.verifierGrant.capabilities = [])],
        ['missing approved manifest', (h) => (h.config.approvedProfileManifests = [])],
        ['missing verifier key', (h) => (h.config.verifierKeys = [])],
        ['revoked verifier key', (h) => (h.config.verifierKeys![0]!.revokedAt = now)],
        ['expired verifier key', (h) => (h.config.verifierKeys![0]!.expiresAt = now)],
        ['wrong verifier key host', (h) => (h.config.verifierKeys![0]!.hostId = 'other')],
        ['wrong verifier key scope', (h) => (h.config.verifierKeys![0]!.scopeId = 'other')],
        ['wrong verifier key tenant', (h) => (h.config.verifierKeys![0]!.tenantId = 'other')],
        ['wrong verifier key pool', (h) => (h.config.verifierKeys![0]!.poolId = 'other')],
        [
          'wrong verifier key profile',
          (h) => (h.config.verifierKeys![0]!.allowedProfileDigests = []),
        ],
        [
          'wrong verifier key sandbox boundary',
          (h) => (h.config.verifierKeys![0]!.allowedSandboxBoundaryIds = ['other']),
        ],
      ])('rejects %s', (_label, change) => {
        const h = harness();
        change(h);
        expect(h.evaluate(stage)).toBe(false);
      });

      it.each(['credential', 'grant'] as const)(
        'enforces alternate %s verification grant',
        (source) => {
          for (const change of [
            (grant: SharedVerificationGrant) => (grant.enabled = false),
            (grant: SharedVerificationGrant) => (grant.allowBundleRead = false),
            (grant: SharedVerificationGrant) => (grant.stages = []),
            (grant: SharedVerificationGrant) => (grant.checkIds = []),
            (grant: SharedVerificationGrant) => (grant.profileDigests = []),
          ]) {
            const h = harness();
            const authority = source === 'credential' ? h.verifierCredential : h.verifierGrant;
            change(authority.verificationGrant!);
            expect(h.evaluate(stage)).toBe(false);
          }
        },
      );

      it('enforces primary replacement workspace pins in both session and grant', () => {
        const h = harness();
        expect(h.evaluate(stage, ['test'], 'replacement')).toBe(false);
        h.primary.workspaceIds.push('replacement');
        expect(h.evaluate(stage, ['test'], 'replacement')).toBe(false);
        h.primaryGrant.workspaces.push({
          id: 'replacement',
          repositoryId: 'wrong-repository',
          isolation: 'isolated',
        });
        expect(h.evaluate(stage, ['test'], 'replacement')).toBe(false);
        h.primaryGrant.workspaces[1]!.repositoryId = 'repository';
        expect(h.evaluate(stage, ['test'], 'replacement')).toBe(true);
      });

      it('cannot count another readiness snapshot of the primary session as an independent verifier', () => {
        const h = harness();
        h.verifier.sessionId = h.primary.sessionId;
        h.verifier.readinessBinding!.sessionId = h.primary.sessionId;
        expect(h.evaluate(stage)).toBe(false);
      });

      it('allows a separately authorized verifier session owned by the same user', () => {
        const h = harness();
        h.verifier.userId = h.primary.userId;
        h.verifierCredential.userId = h.primary.userId;
        h.verifierGrant.ownerUserId = h.primary.userId;
        expect(h.evaluate(stage)).toBe(true);
      });

      it('binds alternate offers to manifest inputs when the policy leaves inputs unpinned', () => {
        const h = harness();
        delete h.metadata.effectiveVerificationPolicy!.checks.test!.inputsDigest;
        h.verifier.readiness![0]!.inputsDigest = 'e'.repeat(64);
        expect(h.evaluate(stage)).toBe(false);
        h.verifier.readiness![0]!.inputsDigest = inputsDigest;
        expect(h.evaluate(stage)).toBe(true);
      });

      it('enforces approved manifest input and capability requirements on alternate readiness', () => {
        const h = harness();
        const manifest = h.config.approvedProfileManifests![0]!;
        h.config.approvedProfileManifests = [{ ...manifest, inputsDigest: 'e'.repeat(64) }];
        expect(h.evaluate(stage)).toBe(false);
        h.config.approvedProfileManifests = [
          { ...manifest, requiredCapabilities: ['test', 'specialist'] },
        ];
        expect(h.evaluate(stage)).toBe(false);
        for (const authority of [h.verifier, h.verifierCredential, h.verifierGrant]) {
          authority.capabilities.push('specialist');
        }
        h.verifier.readiness![0]!.requiredCapabilities.push('specialist');
        expect(h.evaluate(stage)).toBe(true);
      });
    },
  );

  describe('SharedPlacement stage-specific split eligibility', () => {
    it.each(['credential', 'grant'] as const)(
      'requires primary work upload and check consent from %s',
      (source) => {
        for (const change of [
          (grant: SharedVerificationGrant) => (grant.enabled = false),
          (grant: SharedVerificationGrant) => (grant.allowBundleUpload = false),
          (grant: SharedVerificationGrant) => (grant.stages = []),
          (grant: SharedVerificationGrant) => (grant.checkIds = []),
          (grant: SharedVerificationGrant) => (grant.profileDigests = []),
        ]) {
          const h = harness();
          const authority = source === 'credential' ? h.primaryCredential : h.primaryGrant;
          change(authority.verificationGrant!);
          expect(h.evaluate('work')).toBe(false);
          expect(h.evaluate('review')).toBe(true);
          expect(h.evaluate('qa')).toBe(true);
        }
      },
    );

    it('requires an isolated QA workspace even without a replacement pin', () => {
      const h = harness();
      h.primaryGrant.workspaces[0]!.isolation = 'exclusive';
      expect(h.evaluate('qa')).toBe(false);
      expect(h.evaluate('qa', ['test'], 'workspace')).toBe(false);
      expect(h.evaluate('work')).toBe(true);
      expect(h.evaluate('review')).toBe(true);
    });
  });
});

describe('SharedPlanning admission', () => {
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
        (
          _caller: Coordination.SharedCredential,
          input: Coordination.SharedStatusInput,
        ): Status => ({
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
    it('observes admitted metadata while continuing to read eligibility on every admission', async () => {
      const f = fixture();
      f.parent.htmlUrl = 'https://github.com/Owner/Repo/issues/7';
      await f.planning.admit('bearer', f.admit, f.principal);
      const key = {
        tenantId,
        integrationId: f.scope.integrationId,
        installationId: f.scope.installationId,
        repositoryId: f.scope.repositoryId,
        issueNumber: f.parent.number,
      };
      expect(f.store.getIssueMetadata(key)).toMatchObject({
        title: f.parent.title,
        htmlUrl: f.parent.htmlUrl,
        labels: ['crew'],
        fetchedAt: f.clock.now().toISOString(),
      });
      f.parent.labels = [];
      await expect(f.planning.admit('bearer', f.admit, f.principal)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(f.github.getIssue).toHaveBeenCalledTimes(2);
      expect(f.store.getIssueMetadata(key)?.labels).toEqual([]);
    });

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
        f.planning.admit(
          'bearer',
          { ...f.admit, scopeId: 'other', requestId: 'other' },
          f.principal,
        ),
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
      const key = {
        tenantId,
        integrationId: f.scope.integrationId,
        installationId: f.scope.installationId,
        repositoryId: f.scope.repositoryId,
        issueNumber: f.parent.number,
      };
      const observed = f.store.getIssueMetadata(key);
      f.clock.advanceMs(1000);
      f.github.getIssue.mockImplementationOnce(async () => {
        f.credential.permissions = ['plan'];
        return f.parent;
      });
      await expect(f.planning.admit('bearer', f.admit, f.principal)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(f.store.listSharedRuns(tenantId)).toHaveLength(1);
      expect(f.store.getIssueMetadata(key)).toEqual(observed);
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
      expect(f.collaborators.asyncCredential).toHaveBeenCalledTimes(4);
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
      expect(fence).toHaveBeenCalledTimes(5);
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
});

describe('SharedPlanning initial plans', () => {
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
  const task = (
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
    const metadata: Coordination.SharedRunRecord = {
      tenantId,
      scopeId: scope.scopeId,
      runId: 'run',
      parentIssueId: 'parent',
      planningAttempt: 1,
      planningState: 'claimed',
      projectionState: 'pending',
      taskLabels: {},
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
      state: 'planning',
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
      placedTask: vi.fn(
        (_metadata: Coordination.SharedRunRecord, definition: Coordination.SharedPlanTask) => ({
          capabilities: [...definition.capabilities, 'placed-worker'],
          reviewCapabilities: [...definition.reviewCapabilities, 'placed-reviewer'],
          workChecks: ['work-check'],
          reviewChecks: ['review-check'],
          paths: [`src/${definition.key}.ts`],
        }),
      ),
      unionQaCapabilities: vi.fn(),
      unionQaChecks: vi.fn(),
      currentCandidateAuthority: unused,
      evaluateSessionReadiness: unused,
      held: (current: Coordination.SharedAssignmentRecord) => current.state === 'active',
      dashboard: vi.fn(() => 'Plan dashboard'),
      openQuestion: unused,
      questionBlocks: vi.fn(() => false),
      projectQuestion: unused,
      publishInvitation: unused,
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
    const input: Coordination.SharedPlanInput = {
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
      tasks: [task('work'), task('integration', { integration: true, dependsOn: ['work'] })],
      territory: ['src'],
      contracts: ['public-api'],
    };
    return {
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

  const sequenceArbiter = (): CrossCrewArbiter => ({
    mode: 'hybrid',
    evaluateEvent: () => ({ kind: 'allow' }),
    evaluatePlan: (context) => {
      const local = context.blackboard.entries.find((entry) => entry.runId === context.runId)!;
      const dependentTaskId = local.tasks.find((entry) => entry.key === 'work')!.taskId;
      const terms: CrossCrewDependencyTerms = {
        dependentRunId: context.runId,
        dependentTaskId,
        upstreamRunId: 'peer',
        gitMode: 'wait_only',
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
            terms: { reason: 'Wait for the peer contract', dependencies: [terms] },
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
    },
  });

  function addPeer(f: ReturnType<typeof fixture>) {
    f.store.insertCrewRun({ ...f.run, id: 'peer', state: 'executing' });
    f.store.putSharedRun({
      ...f.metadata,
      runId: 'peer',
      parentIssueId: 'peer-parent',
      coordination: undefined,
    });
  }

  describe('SharedPlanning plan orchestration', () => {
    it('replays without remote issue lookups or duplicate writes while rechecking assignment and design authority', async () => {
      const f = fixture();
      f.input.tasks[0]!.existingIssueId = f.issue.id;
      const first = await f.planning.plan('token', f.input, f.principal);
      const second = await f.planning.plan('token', f.input, f.principal);
      expect(second).toEqual(first);
      expect(f.github.findIssue).toHaveBeenCalledTimes(1);
      expect(f.github.parent).toHaveBeenCalledTimes(1);
      expect(f.collaborators.currentAssignment).toHaveBeenCalledTimes(4);
      expect(f.collaborators.designAuthorization).toHaveBeenCalledTimes(4);
      expect(f.collaborators.refreshReady).toHaveBeenCalledTimes(1);
      expect(f.store.listTasks('run')).toHaveLength(2);
      f.design.registryRevision += 1;
      await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
        code: 'DESIGN_NOT_ACCEPTED',
      });
      expect(f.store.listTasks('run')).toHaveLength(2);
    });

    it('requires plan permission and canonical pinned design identity before issue preflight', async () => {
      const f = fixture();
      f.input.tasks[0]!.existingIssueId = f.issue.id;
      f.credential.permissions = ['operator'];
      await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(f.collaborators.currentAssignment).not.toHaveBeenCalled();
      f.credential.permissions = ['plan'];
      f.design.reviewerMemberId = 'replacement-reviewer';
      await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
        code: 'DESIGN_NOT_ACCEPTED',
      });
      expect(f.github.findIssue).not.toHaveBeenCalled();
      expect(f.store.listTasks('run')).toEqual([]);
    });

    it('rechecks authority after asynchronous existing-issue lookup', async () => {
      const f = fixture();
      f.input.tasks[0]!.existingIssueId = f.issue.id;
      f.github.parent.mockImplementationOnce(async () => {
        f.credential.permissions = [];
        return undefined;
      });
      await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(f.collaborators.asyncCredential).toHaveBeenCalledTimes(2);
      expect(f.store.listTasks('run')).toEqual([]);
      expect(f.store.getSharedRequest(tenantId, f.credential.id, 'plan', 'plan')).toBeUndefined();
    });

    it.each(['closed', 'pull-request', 'another-parent'] as const)(
      'rejects an existing issue that is %s without committing tasks',
      async (kind) => {
        const f = fixture();
        f.input.tasks[0]!.existingIssueId = f.issue.id;
        if (kind === 'closed') f.issue.state = 'closed';
        if (kind === 'pull-request') f.issue.pullRequest = true;
        if (kind === 'another-parent')
          f.github.parent.mockResolvedValueOnce({ ...f.issue, id: 'other-parent' });
        await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
          code: kind === 'another-parent' ? 'CONFLICT' : 'FORBIDDEN',
        });
        expect(f.store.listTasks('run')).toEqual([]);
        expect(f.store.getCrewRevision(tenantId, 'run')).toBe(f.input.expectedRevision);
      },
    );

    it('blocks a stale graph or author question before placement and task creation', async () => {
      const f = fixture();
      f.collaborators.questionBlocks.mockReturnValueOnce(true);
      await expect(f.planning.plan('token', f.input, f.principal)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'waiting on GitHub issue author',
      });
      await expect(
        f.planning.plan('token', { ...f.input, expectedRevision: -1 }, f.principal),
      ).rejects.toMatchObject({ code: 'STALE_REVISION' });
      expect(f.collaborators.placedTask).not.toHaveBeenCalled();
      expect(f.store.listTasks('run')).toEqual([]);
    });

    it('pins native task IDs across graph, placement, projections, and cross-crew obligations', async () => {
      const f = fixture([sequenceArbiter()]);
      addPeer(f);
      const result = await f.planning.plan('token', f.input, f.principal);
      const metadata = f.store.getSharedRun(tenantId, 'run')!;
      const workId = Object.entries(metadata.taskLabels).find(
        ([, label]) => label.key === 'work',
      )![0];
      const integrationId = Object.entries(metadata.taskLabels).find(
        ([, label]) => label.key === 'integration',
      )![0];
      expect(result.taskIds).toEqual(expect.arrayContaining([workId, integrationId]));
      expect([workId, integrationId]).not.toContain('work');
      expect(f.store.getTask(tenantId, integrationId)!.dependsOn).toEqual([workId]);
      expect(metadata.taskLabels[workId]).toMatchObject({
        capabilities: ['planner-added', 'placed-worker'],
        reviewCapabilities: ['reviewer-added', 'placed-reviewer'],
        workChecks: ['work-check'],
        reviewChecks: ['review-check'],
      });
      expect(
        metadata.projection!.intents.find((intent) => intent.kind === 'dependency'),
      ).toMatchObject({
        taskId: integrationId,
        dependencyId: workId,
      });
      expect(metadata.projection!.tasks[workId]!.marker).toContain(`:task:${workId}`);
      expect(f.store.listCrossCrewDependencies(tenantId, 'scope')).toMatchObject([
        { dependentTaskId: workId, upstreamRunId: 'peer', state: 'waiting' },
      ]);
      expect(f.store.listCrossCrewPacts(tenantId, 'scope')).toMatchObject([
        { decidedBy: 'cross-crew:hybrid', terms: { dependencies: [{ dependentTaskId: workId }] } },
      ]);
      expect(f.store.listTaskDecisions(tenantId, 'run')).toMatchObject([
        { taskId: workId, decisionClass: 'B', decidedBy: 'cross-crew:hybrid' },
      ]);
      expect(metadata).toMatchObject({
        planningState: 'planned',
        stage: 'in_dev',
        territory: ['src'],
        contracts: ['public-api'],
        requiredChecks: ['test'],
      });
      expect(metadata.coordination!.assignments[0]!.noProgressDeadlineAt).toBe(
        '2026-12-24T12:02:00.000Z',
      );
      expect(f.collaborators.refreshReady).toHaveBeenCalledWith(
        f.credential,
        expect.objectContaining({ run: expect.objectContaining({ id: 'run' }) }),
        'correlation',
        'plan',
      );
      expect(f.collaborators.unionQaChecks).toHaveBeenCalledWith(expect.anything(), [
        'src/work.ts',
        'src/integration.ts',
      ]);
    });

    it('rolls back graph, coordination, metadata, revision, and replay after a readiness failure', async () => {
      const f = fixture([sequenceArbiter()]);
      addPeer(f);
      const originalMetadata = f.store.getSharedRun(tenantId, 'run');
      const originalRun = f.store.getCrewRun(tenantId, 'run');
      const failure = new Error('readiness failed');
      f.collaborators.refreshReady.mockImplementationOnce(() => {
        throw failure;
      });
      await expect(f.planning.plan('token', f.input, f.principal)).rejects.toBe(failure);
      expect(f.store.listTasks('run')).toEqual([]);
      expect(f.store.listCrossCrewPacts(tenantId, 'scope')).toEqual([]);
      expect(f.store.listCrossCrewDependencies(tenantId, 'scope')).toEqual([]);
      expect(f.store.listTaskDecisions(tenantId, 'run')).toEqual([]);
      expect(f.store.getSharedRun(tenantId, 'run')).toEqual(originalMetadata);
      expect(f.store.getCrewRun(tenantId, 'run')).toEqual(originalRun);
      expect(f.store.getCrewRevision(tenantId, 'run')).toBe(f.input.expectedRevision);
      expect(f.store.getSharedRequest(tenantId, f.credential.id, 'plan', 'plan')).toBeUndefined();
      await expect(f.planning.plan('token', f.input, f.principal)).resolves.toMatchObject({
        runId: 'run',
      });
    });
  });
});

describe('SharedPlanning coordination', () => {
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
        planning.validateSharedPlan([
          task('existing', { substantial: true, existingIssueId: '7' }),
        ]),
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
});

describe('SharedProjection reconciliation', () => {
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
    const github = { getIssue } as unknown as NonNullable<
      Coordination.SharedConfiguration['github']
    >;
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
    it('projects exhausted PR claims across repeated reconciliations and later adoption', async () => {
      const f = fixture();
      const claimKey = 'pull-request:postbox/run-run';
      f.store.putSharedRun({
        ...f.metadata,
        deliveryWriteClaims: [claimKey],
        deliveryWriteClaimMetadata: {
          [claimKey]: { attempts: 3, claimedAt: f.clock.now().toISOString() },
        },
      });
      f.clock.advanceMs(60_000);
      const pr: Coordination.SharedGitHubPullRequest = {
        number: 54,
        url: 'https://github.com/owner/repo/pull/54',
        headBranch: 'postbox/run-run',
        baseBranch: 'main',
        headSha: 'a'.repeat(40),
      };
      const github = {
        listIssues: vi.fn(async () => []),
        createIssue: vi.fn(async () => {
          throw new Error('unexpected follow-up creation');
        }),
        listPullRequests: vi.fn(async (): Promise<Coordination.SharedGitHubPullRequest[]> => []),
        upsertPullRequest: vi.fn<
          NonNullable<Coordination.SharedGitHubExtendedApi['upsertPullRequest']>
        >(async (_scope, _input, authorize) => {
          authorize?.();
          return pr;
        }),
      };
      f.collaborators.capabilityStarvation = () => [];
      f.collaborators.verificationReadinessWaits = () => [];
      f.collaborators.changes = () => [];
      f.collaborators.deliveryEnabled = () => true;
      f.collaborators.advanceDelivery = async (authorize) => {
        const delivered = await deliverVerifiedPullRequest(github, {
          scope: f.scope,
          tenantId,
          store: f.store,
          runId: f.run.id,
          title: 'Deliver run',
          summary: 'Verified implementation',
          parentIssueNumber: 7,
          baseBranch: pr.baseBranch,
          headSha: pr.headSha,
          qaStage: 'off',
          findings: [],
          decisions: [],
          clock: f.clock,
          authorize,
        });
        const current = authorize();
        Object.assign(current.metadata, delivered, { waitReason: 'none' });
        f.store.putSharedRun(current.metadata);
      };
      vi.spyOn(f.projection, 'observeRemote').mockResolvedValue(true);
      const dashboards: string[] = [];
      const projector = f.projection.projector();
      vi.spyOn(projector, 'reconcile').mockImplementation(async (_runId, authorize, render) => {
        authorize();
        dashboards.push(render(f.context().metadata, f.scope));
        return result;
      });
      vi.spyOn(f.projection, 'projector').mockReturnValue(projector);

      for (let pass = 0; pass < 3; pass++) {
        await expect(
          f.projection.runProjectionPass(f.context, `triage-${pass}`),
        ).rejects.toMatchObject({ code: 'UNCERTAIN' });
        expect(f.context().metadata.waitReason).toBe('waiting_on_operator_triage');
        expect(dashboards.at(-1)).toContain(
          'Delivery PR creation exhausted its automatic retry budget; operator triage is required.',
        );
        expect(github.upsertPullRequest).not.toHaveBeenCalled();
        f.clock.advanceMs(60_000);
      }

      github.listPullRequests.mockResolvedValue([pr]);
      await f.projection.runProjectionPass(f.context, 'adopt');
      expect(github.upsertPullRequest).toHaveBeenCalledTimes(1);
      expect(github.upsertPullRequest).toHaveBeenCalledWith(
        f.scope,
        expect.objectContaining({ number: pr.number }),
        expect.any(Function),
      );
      expect(f.context().metadata.waitReason).toBe('none');
      expect(dashboards.at(-1)).toContain('Delivery PR: #54');
      expect(dashboards.at(-1)).not.toContain('operator triage');
    });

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

        await expect(
          f.projection.projectAutomatically('token', 'run', fence),
        ).rejects.toMatchObject({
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
});

describe('SharedProjection presentation and remote state', () => {
  const tenantId = 'shared:projection';
  const now = '2026-12-24T12:00:00.000Z';
  const future = '2026-12-24T13:00:00.000Z';
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const stores: MemoryStore[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });

  function fixture(missionControlUrl = 'https://control.example/app/?secret=hidden#private') {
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
      permissions: ['operator'],
      repositories: [{ installationId: '1', repositoryId: '2' }],
      roles: ['worker'],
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
      taskLabels: {
        task: {
          key: 'task',
          title: 'Build *feature*',
          capabilities: [],
          reviewCapabilities: [],
          integration: false,
        },
      },
      memberIdentities: [],
      projection: {
        parentIssueNumber: 7,
        tasks: {
          task: { substantial: true, marker: 'task-marker', issueId: 'child', issueNumber: 8 },
        },
        intents: [],
      },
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
      brief: 'Build\nThe requested feature',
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
    const parent: GitHubIssue = {
      id: 'issue',
      number: 7,
      title: 'Build',
      body: 'The requested feature',
      labels: ['crew'],
      state: 'open',
      pullRequest: false,
      appCreator: false,
    };
    const github = {
      getIssue: vi.fn(async () => parent),
      parent: vi.fn(async () => parent),
      relation: vi.fn(async (): Promise<string[]> => []),
    };
    const adapter = github as unknown as NonNullable<Coordination.SharedConfiguration['github']>;
    const config = { github: adapter, verifyRepository: vi.fn(async () => scope) };
    const unused = () => {
      throw new Error('unexpected projection collaborator');
    };
    const overrides = {
      authenticate: vi.fn(() => ({ credential, principal })),
      asyncCredential: vi.fn(() => credential),
      boundRun: vi.fn(context),
      github: () => adapter,
      taskView: (
        _metadata: Coordination.SharedRunRecord,
        _scope: Coordination.SharedScopeRecord,
        task: Task,
      ) => ({ taskId: task.id, title: metadata.taskLabels[task.id]!.title, state: 'active' }),
      artifactAllowed: () => true,
      capabilityStarvation: () => [],
      verificationReadinessWaits: () => [],
      deliveryEnabled: () => false,
      changes: () => [],
      outcomeFor: (metadata: Coordination.SharedRunRecord, task: Task) =>
        metadata.coordination?.outcomes.find(
          (outcome) => outcome.taskId === task.id && outcome.attempt === task.attempt,
        ),
      qaCapabilitiesOf: () => ['ios-arm64'],
      hasRole: (
        authority: Pick<Coordination.SharedCredential, 'roles' | 'capabilities'>,
        role: Coordination.CanonicalSharedRole,
      ) =>
        authority.roles.map(normalizeSharedRole).includes(role) ||
        (role === 'qa' && authority.capabilities.includes('qa')),
      failDownstreamCrossCrewDependenciesInTx: vi.fn(() => false),
      notify: vi.fn(),
    };
    const collaborators: SharedProjectionCollaborators = {
      ...overrides,
      withLease: unused,
      replay: unused,
      ingestQuestionAnswers: unused,
      refreshReady: unused,
      advanceDelivery: unused,
      reconcileDeliveryPullRequest: unused,
    };
    const projection = new SharedProjection(
      store,
      clock,
      config,
      tenantId,
      collaborators,
      missionControlUrl,
    );
    return {
      store,
      clock,
      scope,
      credential,
      principal,
      task,
      parent,
      github,
      config,
      projection,
      collaborators: overrides,
      context,
    };
  }

  function qaWait(metadata: Coordination.SharedRunRecord) {
    const checkId = 'private-check:/tmp/provider';
    const pin = {
      profileVersion: '1',
      profileDigest: hash('profile'),
      inputsDigest: hash('inputs'),
      requiredCapabilities: ['ios-arm64'],
    };
    metadata.effectiveVerificationPolicy = {
      policyVersion: '1',
      policyDigest: hash('policy'),
      rules: [],
      checks: { [checkId]: pin },
      stageChecks: { work: [], review: [], qa: [checkId] },
    };
    metadata.qaState = 'in_qa';
    metadata.qaAttempt = 2;
    metadata.reviewedIntegrationSha = 'a'.repeat(40);
    metadata.reviewedIntegrationTreeSha = 'b'.repeat(40);
    const job: Coordination.SharedVerificationJobRecord = {
      jobId: 'current-job',
      runId: metadata.runId,
      scopeId: metadata.scopeId,
      stage: 'qa',
      target: {
        kind: 'integrated_qa',
        runId: metadata.runId,
        scopeId: metadata.scopeId,
        qaAttempt: 2,
        integratedCommitSha: metadata.reviewedIntegrationSha,
        integratedTreeSha: metadata.reviewedIntegrationTreeSha,
      },
      checkId,
      profileVersion: pin.profileVersion,
      profileDigest: pin.profileDigest,
      policyDigest: metadata.effectiveVerificationPolicy.policyDigest,
      inputsDigest: pin.inputsDigest,
      inputDigest: hash('input'),
      requiredChecksDigest: hash(
        canonicalCrewPayload([
          {
            checkId,
            stage: 'qa',
            profileVersion: pin.profileVersion,
            profileDigest: pin.profileDigest,
          },
        ]),
      ),
      eligibilityGeneration: 1,
      state: 'waiting_unavailable',
      latestGeneration: 0,
      generations: [],
      recovery: {
        replacementsUsed: 0,
        maxReplacements: 1,
        failedEnvironments: [],
        waitingSince: '2026-12-24T11:00:00.000Z',
        waitEscalatedAt: now,
        lastOutcome: 'unavailable',
        lastReason: 'runtime_unavailable',
      },
      createdAt: now,
      updatedAt: now,
    };
    metadata.coordination!.verificationJobs = [job];
    return job;
  }

  describe('SharedProjection direct module regressions', () => {
    it('renders escaped task text, stable update time and a sanitized Mission Control link', () => {
      const f = fixture();
      const metadata = f.context().metadata;
      metadata.reconciliation = { decisions: { scope: 'owner *decision*' } };
      metadata.projection!.intents.push({
        key: 'cleared',
        kind: 'verification_alert',
        marker: 'cleared',
        state: 'blocked',
        alertStatus: 'cleared',
        generation: 0,
        retries: 0,
        desiredRevision: 0,
        payloadHash: hash('cleared'),
      });
      expect(f.projection.dashboard(metadata, f.scope)).toBe(
        [
          'Shared crew run',
          `State: executing; planning: complete; revision: ${f.store.getCrewRevision(tenantId, 'run')}`,
          'Stage: In Dev',
          '[Mission Control](<https://control.example/app/mission-control?run=run>)',
          '',
          '| Stage | Wave | Shipped | Contributors |',
          '| --- | --- | --- | --- |',
          '| In Dev | 1 / 1 | 0 / 1 | 0 |',
          '',
          'Tasks',
          '- [ ] Build \\*feature\\* — active (attempt 1) #8',
          'Contributors',
          '- Owner decision: owner \\*decision\\*',
          `Updated: ${now}`,
        ].join('\n'),
      );
      expect(
        fixture('https://user:secret@control.example').projection.missionControlDashboard(
          'run',
          'In Dev',
          [f.task],
          ['task'],
          0,
        ),
      ).toEqual([]);
    });

    it('quarantines live assignments once on opt-out and retains quarantine when the label returns', async () => {
      const f = fixture();
      f.parent.labels = [];
      const authorize = vi.fn();
      expect(await f.projection.observeRemote('run', authorize)).toBe(false);
      expect(await f.projection.observeRemote('run', authorize)).toBe(false);
      expect(
        f.store.getIssueMetadata({
          tenantId,
          integrationId: f.scope.integrationId,
          installationId: f.scope.installationId,
          repositoryId: f.scope.repositoryId,
          issueNumber: f.parent.number,
        }),
      ).toMatchObject({
        title: f.parent.title,
        labels: [],
        fetchedAt: f.clock.now().toISOString(),
      });
      expect(f.github.getIssue).toHaveBeenCalledTimes(2);
      const metadata = f.context().metadata;
      expect(metadata.projectionState).toBe('blocked');
      expect(metadata.reconciliation?.blocked).toBe('opted_out');
      expect(metadata.coordination!.assignments[0]!.state).toBe('suspect');
      expect(metadata.coordination!.quarantines).toEqual([
        expect.objectContaining({
          assignmentId: 'assignment',
          workspaceId: 'workspace',
          scopeId: 'scope',
        }),
      ]);
      expect(f.collaborators.failDownstreamCrossCrewDependenciesInTx).toHaveBeenCalledWith(
        'scope',
        'run',
        now,
      );
      expect(f.collaborators.notify).toHaveBeenCalledWith('scope');
      f.parent.labels = ['crew'];
      expect(await f.projection.observeRemote('run', authorize)).toBe(false);
      expect(f.context().metadata.reconciliation?.blocked).toBe('opted_out');
    });

    it('projects only current QA waits and ignores stale attempt, policy, checks, target and terminal records', () => {
      const f = fixture();
      const metadata = f.context().metadata;
      const job = qaWait(metadata);
      const stale = (id: string, patch: Partial<Coordination.SharedVerificationJobRecord>) => ({
        ...structuredClone(job),
        jobId: id,
        ...patch,
      });
      metadata.coordination!.verificationJobs!.push(
        stale('old-attempt', {
          target: { ...job.target, qaAttempt: 1 } as Coordination.VerificationQaIdentity,
        }),
        stale('old-policy', { policyDigest: hash('old-policy') }),
        stale('old-checks', { requiredChecksDigest: hash('old-checks') }),
        stale('old-tree', {
          target: {
            ...job.target,
            integratedTreeSha: 'c'.repeat(40),
          } as Coordination.VerificationQaIdentity,
        }),
        stale('wrong-scope', { scopeId: 'another-scope' }),
        stale('superseded', { state: 'superseded' }),
        stale('passed', { state: 'passed' }),
      );
      expect(
        f.projection.buildCurrentVerificationWaits(metadata).map((entry) => entry.jobId),
      ).toEqual(['current-job']);
      expect(f.projection.buildVerificationWaitEntries(metadata)).toEqual([
        expect.objectContaining({
          label: 'QA',
          diagnostic: expect.objectContaining({ needsTriage: true }),
        }),
      ]);
      expect(JSON.stringify(f.projection.buildVerificationWaitEntries(metadata))).not.toContain(
        job.checkId,
      );
      metadata.reconciliation = { blocked: 'repository_revoked', decisions: {} };
      expect(f.projection.buildCurrentVerificationWaits(metadata)).toEqual([]);
    });
  });

  describe('SharedProjection authority and alert lifecycle', () => {
    it.each(['repository', 'parent', 'child'] as const)(
      'rejects authority lost during the %s read before committing remote observations',
      async (boundary) => {
        const f = fixture();
        let permitted = true;
        const authorize = () => {
          if (!permitted) throw new PostboxError('FORBIDDEN', 'authority expired');
        };
        if (boundary === 'repository')
          f.config.verifyRepository.mockImplementation(async () => {
            permitted = false;
            return f.scope;
          });
        if (boundary === 'parent')
          f.github.getIssue.mockImplementation(async () => {
            permitted = false;
            return f.parent;
          });
        if (boundary === 'child') {
          const metadata = f.context().metadata;
          metadata.projection!.intents.push({
            key: 'child',
            kind: 'child',
            taskId: 'task',
            marker: 'child',
            state: 'confirmed',
            generation: 1,
            retries: 0,
            desiredRevision: 0,
            payloadHash: hash('child'),
          });
          f.store.putSharedRun(metadata);
          f.github.parent.mockImplementation(async () => {
            permitted = false;
            return { ...f.parent, id: 'different-parent' };
          });
        }
        await expect(f.projection.observeRemote('run', authorize)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        const after = f.context().metadata;
        expect(after.projectionState).toBe('confirmed');
        expect(after.coordination!.assignments[0]!.state).toBe('active');
        expect(after.coordination!.quarantines).toEqual([]);
        expect(after.projection!.intents.every((intent) => intent.state === 'confirmed')).toBe(
          true,
        );
        expect(f.collaborators.failDownstreamCrossCrewDependenciesInTx).not.toHaveBeenCalled();
      },
    );

    it('records native relationship changes as blocked decisions without mutating task attempts', async () => {
      const f = fixture();
      const metadata = f.context().metadata;
      metadata.projection!.intents.push({
        key: 'child',
        kind: 'child',
        taskId: 'task',
        marker: 'child',
        state: 'confirmed',
        generation: 1,
        retries: 0,
        desiredRevision: 0,
        payloadHash: hash('child'),
      });
      f.store.putSharedRun(metadata);
      f.github.parent.mockResolvedValue({ ...f.parent, id: 'different-parent' });
      expect(await f.projection.observeRemote('run', () => {})).toBe(true);
      const after = f.context().metadata;
      expect(after.projection!.intents[0]).toMatchObject({
        state: 'blocked',
        lastError: 'CONFLICT',
      });
      expect(after.reconciliation?.decisions.child).toBe(
        'human native parent changed; operator decision required',
      );
      expect(f.store.getTask(tenantId, 'task')).toEqual(f.task);
    });

    it('deduplicates capability alerts, suppresses the parallel timeout, and clears stale waits without clearing owner decisions', () => {
      const f = fixture();
      const metadata = f.context().metadata;
      const job = qaWait(metadata);
      metadata.ownerNeeded = true;
      metadata.waitReason = 'waiting_on_github_author';
      metadata.reconciliation = { decisions: { owner: 'clarification remains pending' } };
      expect(f.projection.syncVerificationAlertIntentsInTx(metadata, now)).toBe(true);
      expect(metadata.projectionState).toBe('pending');
      expect(metadata.projection!.intents).toHaveLength(1);
      expect(metadata.projection!.intents[0]).toMatchObject({
        kind: 'verification_alert',
        noticeKind: 'missing_capability',
        alertStatus: 'active',
      });
      expect(f.projection.syncVerificationAlertIntentsInTx(metadata, now)).toBe(false);
      job.state = 'superseded';
      expect(f.projection.syncVerificationAlertIntentsInTx(metadata, future)).toBe(true);
      expect(metadata.projection!.intents[0]).toMatchObject({
        alertStatus: 'cleared',
        clearedAt: future,
      });
      expect(f.projection.syncVerificationAlertIntentsInTx(metadata, future)).toBe(false);
      expect(metadata.ownerNeeded).toBe(true);
      expect(metadata.waitReason).toBe('waiting_on_github_author');
      expect(metadata.reconciliation.decisions).toEqual({ owner: 'clarification remains pending' });
    });
  });

  describe('SharedProjection candidate wait binding', () => {
    it.each(['work', 'review'] as const)(
      'requires the current %s attempt and source, and rejects completed work waits',
      (stage) => {
        const f = fixture();
        const metadata = f.context().metadata;
        const job = qaWait(metadata);
        job.stage = stage;
        metadata.effectiveVerificationPolicy!.stageChecks[stage] = [job.checkId];
        job.requiredChecksDigest = hash(
          canonicalCrewPayload([
            {
              checkId: job.checkId,
              stage,
              profileVersion: job.profileVersion,
              profileDigest: job.profileDigest,
            },
          ]),
        );
        const target: Coordination.VerificationCandidateIdentity = {
          kind: 'candidate',
          scopeId: 'scope',
          runId: 'run',
          taskId: 'task',
          workAttempt: 1,
          originalProducerMemberId: 'member',
          originalProducerUserId: 'user',
          baseSha: 'a'.repeat(40),
          commitSha: 'b'.repeat(40),
          treeSha: 'c'.repeat(40),
          sourceDigest: hash('source'),
        };
        job.target = target;
        const waiting: Coordination.SharedWaitingCandidateRecord = {
          waitingCandidateId: 'waiting',
          originalAssignmentId: 'assignment',
          originalProducerMemberId: target.originalProducerMemberId,
          originalProducerUserId: target.originalProducerUserId,
          taskId: 'task',
          workAttempt: 1,
          baseSha: target.baseSha,
          commitSha: target.commitSha,
          treeSha: target.treeSha,
          sourceDigest: target.sourceDigest,
          policyDigest: job.policyDigest,
          requiredChecks: [job.checkId],
          requiredChecksDigest: job.requiredChecksDigest,
          unavailableCheckIds: [job.checkId],
          transferKey: 'transfer',
          verificationJobIds: [job.jobId],
          resumeState: 'waiting_checks',
          createdAt: now,
          updatedAt: now,
        };
        if (stage === 'work') {
          metadata.coordination!.waitingCandidates = [waiting];
        } else {
          f.store.updateTask({ ...f.task, state: 'completed' });
          metadata.coordination!.assignments[0]!.state = 'completed';
          metadata.coordination!.outcomes.push({
            taskId: 'task',
            attempt: 1,
            assignmentId: 'assignment',
            outcome: 'completed',
            sourceDigest: target.sourceDigest,
            evidenceDigest: hash('evidence'),
            checks: [],
            checksDigest: hash('checks'),
            artifacts: [],
            completedAt: now,
          });
        }
        expect(
          f.projection.buildCurrentVerificationWaits(metadata).map((entry) => entry.jobId),
        ).toEqual([job.jobId]);
        for (const patch of [
          { workAttempt: 0 },
          { sourceDigest: hash('older-source') },
          { originalProducerUserId: 'other-user' },
        ]) {
          job.target = { ...target, ...patch };
          expect(f.projection.buildCurrentVerificationWaits(metadata)).toEqual([]);
        }
        job.target = target;
        if (stage === 'work') {
          waiting.completedAt = now;
        } else {
          f.store.updateTask({ ...f.task, state: 'in_progress' });
        }
        expect(f.projection.buildCurrentVerificationWaits(metadata)).toEqual([]);
      },
    );
  });
});

describe('SharedQuestions lifecycle', () => {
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
    const replay: SharedQuestionsCollaborators['replay'] = (
      credential,
      operation,
      input,
      action,
    ) => {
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
      expect(f.store.getTask(tenantId, 'task')).toMatchObject({
        state: 'blocked',
        claimedBy: null,
      });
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
        expect(
          f.store.getSharedRequest(tenantId, 'credential', 'question_ask', 'ask'),
        ).toBeDefined();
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
      const parentHash = hash(
        canonicalCrewPayload({ title: f.details.title, body: f.details.body }),
      );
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
        metadata.pausedByQuestionId = 'question';
        metadata.questions = [
          question(),
          question({ questionId: 'task-question', taskId: 'task' }),
        ];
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
        metadata.questions = [
          question({ taskId: 'task' }),
          question({ questionId: 'run-question' }),
        ];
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
});
