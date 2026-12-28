import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedScopeAuthorizationRecord,
  SharedScopeRecord,
} from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const tenantId = 'shared:scope-authority';
const bearer = 'scope-authority-operator';
const createdAt = '2026-01-01T00:00:00.000Z';
const inviteInput = { repoScope: 'owner/repo', allowedRoles: ['dev'] };
const stores: Store[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));

function fixture(kind: 'memory' | 'sqlite') {
  const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
  stores.push(store);
  const clock = new FakeClock(new Date(createdAt));
  const credential: SharedCredential = {
    id: 'operator-credential',
    audience: 'shared-v1',
    tokenHash: createHash('sha256').update(bearer).digest('hex'),
    userId: 'owner-user',
    poolId: null,
    scopeIds: [],
    repositories: [],
    permissions: ['operator'],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 1,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const scope: SharedScopeRecord = {
    tenantId,
    scopeId: 'scope',
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
    integrationId: 'integration',
    eligibleLabel: 'ready',
    allowedPoolIds: [],
    plannerPoolIds: [],
    requiredChecks: ['test'],
    maxConcurrent: 1,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt,
    updatedAt: createdAt,
  };
  store.putSharedScope(scope);
  const grant: SharedScopeAuthorizationRecord = {
    tenantId,
    scopeId: scope.scopeId,
    installationId: scope.installationId,
    repositoryId: scope.repositoryId,
    operatorUserId: credential.userId,
    automationCredentialId: 'automation-credential',
    acceptedDesignReceiptId: 'design',
    requestId: 'request',
    correlationId: 'correlation',
    createdAt,
    updatedAt: createdAt,
  };
  const shared: SharedConfiguration = {
    collaborationId: 'scope-authority',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 1),
    credentials: [credential],
    verifyRepository: async (identity) => identity,
  };
  const reload = (configuration = shared) => ({
    factory: new FactoryOperatorService(
      buildServices(
        loadConfig({ POSTBOX_LISTENER_PROFILE: 'shared' }, configuration),
        store,
        clock,
      ),
    ),
    pool: new PoolInvitesService({
      store,
      clock,
      shared: configuration,
      coordinatorUrl: 'https://coordinator.example',
      binaryBaseUrl: 'https://artifacts.example/releases',
      verifyGitHubIdentity: async () => null,
    }),
  });
  return { store, scope, grant, shared, credential, reload, ...reload() };
}

const scopes = (factory: FactoryOperatorService) =>
  factory.execute('factory_scopes_list', bearer, {}, 'scope-authority');

describe.each(['memory', 'sqlite'] as const)('%s durable operator scope authority', (kind) => {
  it.each(['operator subject', 'automation credential'] as const)(
    'uses the exact stored grant for %s after configuration and service reload',
    async (identity) => {
      const h = fixture(kind);
      h.store.putSharedScopeAuthorization(h.grant);
      const reloaded: SharedConfiguration = {
        ...h.shared,
        credentials: [
          {
            ...h.credential,
            id:
              identity === 'operator subject'
                ? 'rotated-owner-credential'
                : h.grant.automationCredentialId,
            userId: identity === 'operator subject' ? h.grant.operatorUserId : 'automation-user',
          },
        ],
      };
      const { factory, pool } = h.reload(reloaded);
      expect((await scopes(factory)).scopes.map((scope) => scope.scopeId)).toEqual(['scope']);
      const created = pool.create(bearer, inviteInput);
      expect(pool.list(bearer, { scopeId: 'scope' })).toMatchObject([
        { inviteId: created.invite.inviteId },
      ]);
      expect(pool.revoke(bearer, created.invite.inviteId).status).toBe('revoked');
      expect(reloaded.credentials[0]!.scopeIds).toEqual([]);
      expect(reloaded.credentials[0]!.repositories).toEqual([]);
    },
  );

  it.each([
    { tenantId: 'shared:other' },
    { scopeId: 'other-scope' },
    { installationId: '010' },
    { repositoryId: '020' },
    { operatorUserId: 'other-user', automationCredentialId: 'other-credential' },
  ])('does not use a grant with a mismatched binding: %j', async (patch) => {
    const h = fixture(kind);
    h.store.putSharedScopeAuthorization({ ...h.grant, ...patch });
    expect((await scopes(h.factory)).scopes).toEqual([]);
    expect(() => h.pool.create(bearer, inviteInput)).toThrow('operator lacks authority');
    expect(() => h.pool.list(bearer, { scopeId: 'scope' })).toThrow('operator lacks authority');
  });

  it.each(['deleted', 'revoked', 'expired', 'audience', 'permissions', 'contributor'] as const)(
    'rechecks current credentials after a durable grant: %s',
    async (change) => {
      const h = fixture(kind);
      h.store.putSharedScopeAuthorization(h.grant);
      const created = h.pool.create(bearer, inviteInput);
      expect((await scopes(h.factory)).scopes).toHaveLength(1);
      const current = { ...h.credential };
      h.shared.credentials = change === 'deleted' ? [] : [current];
      if (change === 'revoked') current.revokedAt = createdAt;
      if (change === 'expired') current.expiresAt = createdAt;
      if (change === 'audience') current.audience = 'legacy';
      if (change === 'permissions') current.permissions = ['watch'];
      if (change === 'contributor') {
        current.permissions = ['contribute'];
        current.poolId = 'contributor-pool';
      }
      const code =
        change === 'permissions' || change === 'contributor' ? 'FORBIDDEN' : 'UNAUTHENTICATED';
      await expect(scopes(h.factory)).rejects.toMatchObject({ code });
      for (const action of [
        () => h.pool.create(bearer, inviteInput),
        () => h.pool.list(bearer),
        () => h.pool.revoke(bearer, created.invite.inviteId),
      ])
        expect(action).toThrow(expect.objectContaining({ code }));
    },
  );

  it('retains static authority without a durable grant and keeps disabled scopes visible', async () => {
    const h = fixture(kind);
    h.credential.scopeIds = ['scope'];
    h.credential.repositories = [{ installationId: '10', repositoryId: '20' }];
    expect((await scopes(h.factory)).scopes).toHaveLength(1);
    const created = h.pool.create(bearer, inviteInput);
    h.store.putSharedScope({ ...h.scope, enabled: false });
    expect((await scopes(h.factory)).scopes).toMatchObject([{ scopeId: 'scope', enabled: false }]);
    expect(h.pool.list(bearer)).toHaveLength(1);
    expect(h.pool.revoke(bearer, created.invite.inviteId).status).toBe('revoked');
    expect(() => h.pool.create(bearer, inviteInput)).toThrow('enabled shared scope');
    h.credential.repositories = [];
    expect((await scopes(h.factory)).scopes).toEqual([]);
  });

  it('does not expand a different operator to the granted scope', async () => {
    const h = fixture(kind);
    h.store.putSharedScopeAuthorization(h.grant);
    h.credential.userId = 'another-operator';
    expect((await scopes(h.factory)).scopes).toEqual([]);
    expect(() => h.pool.create(bearer, inviteInput)).toThrow('operator lacks authority');
  });

  it('reads stored ownership again for each visibility and invite operation', async () => {
    const h = fixture(kind);
    h.store.putSharedScopeAuthorization(h.grant);
    const created = h.pool.create(bearer, inviteInput);
    expect((await scopes(h.factory)).scopes).toHaveLength(1);
    expect(h.pool.list(bearer)).toHaveLength(1);
    h.store.putSharedScopeAuthorization({ ...h.grant, operatorUserId: 'new-owner' });
    expect((await scopes(h.factory)).scopes).toEqual([]);
    expect(h.pool.list(bearer)).toEqual([]);
    expect(() => h.pool.revoke(bearer, created.invite.inviteId)).toThrow(
      'operator lacks authority',
    );
    h.credential.scopeIds = ['scope'];
    h.credential.repositories = [{ installationId: '10', repositoryId: '20' }];
    expect((await scopes(h.factory)).scopes).toHaveLength(1);
    expect(h.pool.revoke(bearer, created.invite.inviteId).status).toBe('revoked');
  });
});
