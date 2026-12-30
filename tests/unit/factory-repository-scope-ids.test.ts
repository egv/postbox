import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedGitHubAdapter,
  SharedRepositoryIdentity,
  SharedScopeRecord,
} from '../../src/domain/shared';
import { buildApp } from '../../src/http/app';
import { buildServices } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const tenantId = 'shared:bounded-repository-ids';
const bearer = 'bounded-id-operator';
const now = '2026-01-01T00:00:00.000Z';
const stores: Store[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
});

function identity(length: number, suffix = 'a', repositoryId = '21'): SharedRepositoryIdentity {
  return {
    installationId: '10',
    repositoryId,
    owner: 'O'.repeat(39),
    repository: 'R'.repeat(length - 41) + suffix,
  };
}
const repoScope = (repo: SharedRepositoryIdentity) => `${repo.owner}/${repo.repository}`;

function fixture(kind: 'memory' | 'sqlite', repositories: SharedRepositoryIdentity[]) {
  const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
  stores.push(store);
  const operator: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    tokenHash: createHash('sha256').update(bearer).digest('hex'),
    userId: 'operator-user',
    poolId: null,
    scopeIds: ['seed'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    permissions: ['operator'],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const seed: SharedScopeRecord = {
    tenantId,
    scopeId: 'seed',
    integrationId: 'trusted-integration',
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'seed',
    eligibleLabel: 'ready',
    allowedPoolIds: [],
    plannerPoolIds: [],
    requiredChecks: ['test'],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  store.putSharedScope(seed);
  const github = {
    listInstallationRepositories: vi.fn(async () => repositories),
    resolveRepository: vi.fn(async (_installation: string, owner: string, repository: string) => {
      const found = repositories.find(
        (repo) => repoScope(repo).toLowerCase() === `${owner}/${repository}`.toLowerCase(),
      );
      if (!found) throw new Error('test repository missing');
      return found;
    }),
  };
  const shared: SharedConfiguration = {
    collaborationId: 'bounded-repository-ids',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 1),
    credentials: [
      operator,
      {
        ...operator,
        id: 'automation',
        userId: 'automation-user',
        tokenHash: createHash('sha256').update('automation').digest('hex'),
        permissions: ['watch', 'reconcile'],
      },
    ],
    github: github as unknown as SharedGitHubAdapter,
    verifyRepository: async (repo) => repo,
    acceptedDesigns: [
      {
        receiptId: 'design',
        registryRevision: 1,
        enabled: true,
        authorizedScopeIds: ['seed'],
        receipt: {
          id: 'design',
          runId: 'design-run',
          taskId: 'design-task',
          attempt: 0,
          authorMemberId: 'author',
          reviewerMemberId: 'reviewer',
          reviewerUserId: 'reviewer-user',
          manifestDigest: 'a'.repeat(64),
          decision: 'SHIP',
          proofEvidenceDigest: 'b'.repeat(64),
          validatedByOperatorId: 'operator-user',
        },
      },
    ],
  };
  const services = buildServices(
    loadConfig({ POSTBOX_LISTENER_PROFILE: 'shared' }, shared),
    store,
    new FakeClock(new Date(now)),
  );
  const factory = new FactoryOperatorService(services);
  const app = () => {
    const result = buildApp(services, { factoryOperator: factory });
    apps.push(result);
    return result;
  };
  return { store, services, factory, github, app };
}

describe.each(['memory', 'sqlite'] as const)('%s bounded factory repository scope IDs', (kind) => {
  it.each([128, 129, 140])(
    'discovers and onboards a valid %i-character repository name',
    async (length) => {
      const repo = identity(length);
      const h = fixture(kind, [repo]);
      const input = { repoScope: repoScope(repo), expectedRevision: 0, requestId: 'onboard' };
      expect(input.repoScope).toHaveLength(length);
      const discovered = await h.factory.execute('factory_repositories_list', bearer, {}, 'list');
      expect(discovered.repositories).toContainEqual({
        ...repo,
        repoScope: input.repoScope.toLowerCase(),
        scopes: [],
      });
      const created = await h.factory.execute('factory_repository_onboard', bearer, input, 'first');
      expect(created).toMatchObject({
        ...repo,
        repoScope: input.repoScope.toLowerCase(),
        revision: 1,
      });
      expect(created.scopeId.length).toBeLessThanOrEqual(128);
      if (length === 128) expect(created.scopeId).toBe(input.repoScope.toLowerCase());
      expect(
        h.store.getSharedScopeAuthorization(tenantId, created.scopeId, '10', '21'),
      ).toMatchObject({
        scopeId: created.scopeId,
        operatorUserId: 'operator-user',
        automationCredentialId: 'automation',
      });
      await expect(
        h.factory.execute(
          'factory_scope_settings_update',
          bearer,
          {
            scopeId: created.scopeId,
            requestId: 'edit',
            expectedRevision: 1,
            settings: { eligibleLabel: 'approved' },
          },
          'edit',
        ),
      ).resolves.toMatchObject({ revision: 2, eligibleLabel: 'approved' });
      const reloaded = new FactoryOperatorService(h.services);
      await expect(
        reloaded.execute('factory_repository_onboard', bearer, input, 'retry'),
      ).resolves.toEqual(created);
      expect(h.github.resolveRepository).toHaveBeenCalledTimes(1);
    },
  );
});

it('onboards distinct maximum-length repositories sharing a prefix over HTTP', async () => {
  const first = identity(140, 'a', '21');
  const second = identity(140, 'b', '22');
  const h = fixture('sqlite', [first, second]);
  const app = h.app();
  const scopeIds = new Set<string>();
  for (const repo of [first, second]) {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/factory/repositories/onboard',
      headers: { authorization: `Bearer ${bearer}` },
      payload: {
        repoScope: repoScope(repo),
        expectedRevision: 0,
        requestId: `onboard-${repo.repositoryId}`,
      },
    });
    expect(response.statusCode).toBe(200);
    const result = response.json<{ scopeId: string; repoScope: string; repositoryId: string }>();
    expect(result.scopeId.length).toBeLessThanOrEqual(128);
    expect(result.repoScope).toBe(repoScope(repo).toLowerCase());
    expect(result.repositoryId).toBe(repo.repositoryId);
    scopeIds.add(result.scopeId);
  }
  expect(scopeIds.size).toBe(2);
  const listed = await app.inject({
    url: '/v1/factory/repositories',
    headers: { authorization: `Bearer ${bearer}` },
  });
  expect(listed.statusCode).toBe(200);
  const rows = listed.json<{
    repositories: Array<{ repositoryId: string; scopes: Array<{ scopeId: string }> }>;
  }>().repositories;
  for (const repo of [first, second]) {
    const scopes = rows.find((row) => row.repositoryId === repo.repositoryId)!.scopes;
    expect(scopes).toHaveLength(1);
    expect(scopeIds.has(scopes[0]!.scopeId)).toBe(true);
  }
});
