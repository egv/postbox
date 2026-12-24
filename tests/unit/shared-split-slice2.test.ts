import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
