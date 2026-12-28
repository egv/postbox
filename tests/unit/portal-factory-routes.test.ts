import { createHash } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SharedPortalConfiguration } from '../../src/config/shared-file';
import { PoolInvitesService } from '../../src/services/pool-invites';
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
import { PortalAuthService } from '../../src/services/portal-auth';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { MemoryStore } from '../../src/store/memory';
import type { Store } from '../../src/store/store';

const tenantId = 'shared:factory-repositories';
const createdAt = '2026-01-01T00:00:00.000Z';
const bearer = 'factory-repository-operator';
const contributorBearer = 'factory-repository-contributor';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const existingIdentity = {
  installationId: '10',
  repositoryId: '20',
  owner: 'owner',
  repository: 'existing',
};
const newIdentity = {
  installationId: '10',
  repositoryId: '21',
  owner: 'owner',
  repository: 'new',
};
const onboardInput = { repoScope: 'owner/new', expectedRevision: 0, requestId: 'onboard-request' };
const stores: Store[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
});

function fixture() {
  const store = new MemoryStore();
  stores.push(store);
  const clock = new FakeClock(new Date(createdAt));
  const operator: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    tokenHash: hash(bearer),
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
  const automation: SharedCredential = {
    ...operator,
    id: 'automation',
    userId: 'automation-user',
    tokenHash: hash('automation'),
    permissions: ['reconcile', 'watch'],
  };
  const contributor: SharedCredential = {
    ...operator,
    id: 'contributor',
    userId: 'contributor-user',
    tokenHash: hash(contributorBearer),
    poolId: 'pool',
    permissions: ['contribute', 'watch'],
    roles: ['worker'],
  };
  const seed: SharedScopeRecord & { strictIssueSections: boolean } = {
    ...existingIdentity,
    tenantId,
    scopeId: 'seed',
    integrationId: 'trusted-integration',
    eligibleLabel: 'ready',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: ['test'],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    qaStage: 'required',
    baseBranch: 'main',
    coordinationMode: 'hybrid',
    pactTimeoutSeconds: 600,
    reviewIndependence: 'distinct_user',
    strictIssueSections: true,
    evidenceOnlyPolicy: {
      enabled: true,
      policyVersion: '1',
      policyDigest: 'a'.repeat(64),
      allowedCategories: ['measurement'],
      requiredChecks: ['measurement'],
    },
    verificationPolicy: { rules: [], policyVersion: 'preserved-policy' },
    mailboxes: { worker: 'workers', reviewer: 'reviewers', qa: 'qa' },
    revision: 1,
    createdAt,
    updatedAt: createdAt,
  };
  store.putSharedScope(seed);
  const github = {
    listInstallationRepositories: vi.fn(async (_installationId: string) => [
      existingIdentity,
      newIdentity,
    ]),
    resolveRepository: vi.fn(
      async (_installationId: string, _owner: string, _repository: string) => newIdentity,
    ),
    listRepositoryLabels: vi.fn(async (_identity: SharedRepositoryIdentity) => [
      { id: '1', name: 'ready', color: 'abcdef', description: null },
    ]),
    ensureRepositoryLabel: vi.fn(
      async (
        _identity: SharedRepositoryIdentity,
        input: { name: string; color?: string; description?: string },
        authorize?: () => void,
      ) => {
        authorize?.();
        return {
          id: '2',
          name: input.name,
          color: input.color ?? 'ededed',
          description: input.description ?? null,
        };
      },
    ),
  };
  const shared: SharedConfiguration = {
    collaborationId: 'factory-repositories',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 1),
    credentials: [operator, automation, contributor],
    github: github as unknown as SharedGitHubAdapter,
    verifyRepository: vi.fn(async (identity) => identity),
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
    clock,
  );
  return { store, clock, shared, operator, automation, seed, github, services };
}

const origin = 'https://factory.example';
const prefix = '/v1/portal/factory';
const cookieToken = (cookie: string) => cookie.split(';')[0]!.split('=')[1]!;

function privateResponse(response: LightMyRequestResponse) {
  expect(response.headers['cache-control']).toContain('no-store');
  expect(response.headers['referrer-policy']).toBe('no-referrer');
  for (const secret of [bearer, 'github-test-access', 'github-client-secret'])
    expect(response.body).not.toContain(secret);
}

async function portalFixture(
  options: {
    permission?: 'admin' | 'push';
    portal?: Partial<SharedPortalConfiguration>;
  } = {},
) {
  const h = fixture();
  const portal: SharedPortalConfiguration = {
    githubClientId: 'portal-client',
    githubClientSecret: 'github-client-secret',
    sessionSigningKey: Buffer.alloc(32, 2),
    standingVerifyTtlMs: 1_000,
    sessionTtlMs: 60_000,
    allowedOrgs: ['owner'],
    ...options.portal,
  };
  const standing: { permission: 'admin' | 'push'; newPermission?: 'admin' | 'push' | 'none' } = {
    permission: options.permission ?? 'admin',
  };
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path === '/login/oauth/access_token')
      return Response.json({ access_token: 'github-test-access' });
    if (path === '/user') return Response.json({ id: 123, login: 'octocat', type: 'User' });
    if (path === '/repos/owner/new' && standing.newPermission === 'none')
      return Response.json({}, { status: 404 });
    if (path.startsWith('/repos/')) {
      const identity = path.includes('/new') ? newIdentity : existingIdentity;
      return Response.json({
        id: Number(identity.repositoryId),
        full_name: `${identity.owner}/${identity.repository}`,
        permissions: {
          pull: true,
          [path.includes('/new')
            ? (standing.newPermission ?? standing.permission)
            : standing.permission]: true,
        },
      });
    }
    throw new Error(`unexpected GitHub request: ${path}`);
  });
  const auth = new PortalAuthService({
    shared: h.shared,
    portal,
    store: h.store,
    clock: h.clock,
    fetch,
    coordinatorUrl: origin,
  });
  const start = auth.startOAuth();
  const identity = await auth.completeOAuthCallback({
    code: 'oauth-code',
    state: start.state,
    cookieToken: cookieToken(start.cookie),
  });
  const pool = new PoolInvitesService({
    store: h.store,
    clock: h.clock,
    shared: h.shared,
    coordinatorUrl: origin,
    binaryBaseUrl: 'https://artifacts.example/releases',
    verifyGitHubIdentity: async () => null,
  });
  const factory = new FactoryOperatorService(h.services, { poolInvites: pool });
  const app = buildApp(h.services, {
    factoryOperator: factory,
    portalAuth: auth,
    coordinatorUrl: origin,
  });
  apps.push(app);
  const headers = {
    cookie: identity.cookie.split(';')[0]!,
    origin,
    'x-csrf-token': identity.csrfToken,
  };
  const get = (path: string) =>
    app.inject({ url: `${prefix}${path}`, headers: { cookie: headers.cookie } });
  const post = (path: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `${prefix}${path}`, headers, payload });
  return { ...h, app, factory, auth, portal, standing, fetch, identity, headers, get, post };
}

const routes = [
  { method: 'GET', path: '/scopes' },
  { method: 'GET', path: '/repositories' },
  { method: 'GET', path: '/repositories/labels?scopeId=seed' },
  { method: 'POST', path: '/repositories/onboard', payload: onboardInput },
  {
    method: 'POST',
    path: '/scopes/settings',
    payload: { scopeId: 'seed', expectedRevision: 1, settings: { enabled: false } },
  },
  {
    method: 'POST',
    path: '/repositories/labels/ensure',
    payload: { scopeId: 'seed', name: 'ready' },
  },
  { method: 'POST', path: '/invites/create', payload: { scopeId: 'seed', allowedRoles: ['dev'] } },
] as const;

describe('portal factory route allowlist', () => {
  it('applies current repository and organization allowlists even for configured operators', async () => {
    const h = await portalFixture({
      portal: {
        operatorLogins: ['octocat'],
        allowedOrgs: undefined,
        allowedRepos: ['owner/existing'],
      },
    });
    h.github.listInstallationRepositories.mockResolvedValue([
      existingIdentity,
      newIdentity,
      { ...newIdentity, owner: 'outside', repositoryId: '22' },
    ]);
    const repositories = await h.get('/repositories');
    expect(repositories.statusCode).toBe(200);
    expect(
      repositories
        .json()
        .repositories.map((repository: { repoScope: string }) => repository.repoScope),
    ).toEqual(['owner/existing']);
    const denied = await h.post('/repositories/onboard', onboardInput);
    expect(denied.statusCode).toBe(403);
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
    h.portal.allowedRepos = [];
    const hidden = await h.get('/scopes');
    expect(hidden.statusCode).toBe(200);
    expect(hidden.json().scopes).toEqual([]);
    for (const response of [repositories, denied, hidden]) privateResponse(response);
  });

  it('keeps bearer and cookie transports separate', async () => {
    const h = await portalFixture();
    const bearerOnly = await h.app.inject({
      url: `${prefix}/scopes`,
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(bearerOnly.statusCode).toBe(401);
    const cookieOnly = await h.app.inject({
      url: '/v1/factory/scopes',
      headers: { cookie: h.headers.cookie },
    });
    expect(cookieOnly.statusCode).toBe(401);
    const original = await h.app.inject({
      url: '/v1/factory/scopes',
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(original.statusCode).toBe(200);
    const mutation = await h.app.inject({
      method: 'POST',
      url: '/v1/factory/scopes/settings',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { scopeId: 'seed', expectedRevision: 1, settings: { maxConcurrent: 3 } },
    });
    expect(mutation.statusCode).toBe(200);
    for (const response of [bearerOnly, cookieOnly, original, mutation]) privateResponse(response);
  });

  it.each([
    '/overview',
    '/reconcile',
    '/scopes/upsert',
    '/invites',
    '/invites/revoke',
    '/credentials/status',
    '/runs/control',
    '/audit/tail',
  ])('does not expose unlisted route %s', async (path) => {
    const h = await portalFixture();
    for (const method of ['GET', 'POST'] as const) {
      const response = await h.app.inject({ method, url: `${prefix}${path}`, headers: h.headers });
      expect(response.statusCode).toBe(404);
      privateResponse(response);
    }
  });

  it('keeps wrong-method and malformed-body errors private', async () => {
    const h = await portalFixture();
    const wrongMethod = await h.app.inject({
      method: 'DELETE',
      url: `${prefix}/scopes`,
      headers: h.headers,
    });
    expect(wrongMethod.statusCode).toBe(404);
    const malformed = await h.app.inject({
      method: 'POST',
      url: `${prefix}/repositories/onboard`,
      headers: { ...h.headers, 'content-type': 'application/json' },
      payload: '{',
    });
    expect(malformed.statusCode).toBe(400);
    for (const response of [wrongMethod, malformed]) privateResponse(response);
  });

  it.each(routes)(
    'rejects contributors for $method $path before factory side effects',
    async (route) => {
      const h = await portalFixture({ permission: 'push' });
      const execute = vi.spyOn(h.factory, 'executeAuthenticatedOperator');
      const response = await h.app.inject({
        method: route.method,
        url: `${prefix}${route.path}`,
        headers: h.headers,
        ...('payload' in route ? { payload: route.payload } : {}),
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: 'FORBIDDEN' });
      expect(execute).not.toHaveBeenCalled();
      for (const fn of Object.values(h.github)) expect(fn).not.toHaveBeenCalled();
      privateResponse(response);
    },
  );

  it.each(['missing', 'logout', 'expiry', 'standing'] as const)(
    'rejects session loss: %s',
    async (loss) => {
      const h = await portalFixture();
      if (loss === 'logout') h.auth.logout(cookieToken(h.identity.cookie));
      if (loss === 'expiry') h.clock.advanceMs(60_001);
      if (loss === 'standing') {
        h.standing.permission = 'push';
        h.clock.advanceMs(1_001);
      }
      for (const route of routes) {
        const response = await h.app.inject({
          method: route.method,
          url: `${prefix}${route.path}`,
          headers: { ...h.headers, ...(loss === 'missing' ? { cookie: '' } : {}) },
          ...('payload' in route ? { payload: route.payload } : {}),
        });
        expect(response.statusCode).toBe(loss === 'standing' ? 403 : 401);
        privateResponse(response);
      }
      for (const fn of Object.values(h.github)) expect(fn).not.toHaveBeenCalled();
    },
  );

  it.each(['missing-origin', 'wrong-origin', 'missing-csrf', 'wrong-csrf'] as const)(
    'rejects %s before session or service effects',
    async (failure) => {
      const h = await portalFixture();
      const authenticate = vi.spyOn(h.auth, 'authenticateSession');
      const execute = vi.spyOn(h.factory, 'executeAuthenticatedOperator');
      const headers: Record<string, string> = { ...h.headers };
      if (failure === 'missing-origin') delete headers.origin;
      if (failure === 'wrong-origin') headers.origin = 'https://attacker.example';
      if (failure === 'missing-csrf') delete headers['x-csrf-token'];
      if (failure === 'wrong-csrf') headers['x-csrf-token'] = 'incorrect';
      const response = await h.app.inject({
        method: 'POST',
        url: `${prefix}/repositories/onboard`,
        headers,
        payload: onboardInput,
      });
      expect(response.statusCode).toBe(403);
      expect(authenticate).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(h.shared.verifyRepository).not.toHaveBeenCalled();
      expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
      privateResponse(response);
    },
  );

  it('keeps disabled scopes visible to operators and permits re-enabling', async () => {
    const h = await portalFixture();
    h.store.putSharedScope({ ...h.seed, enabled: false });
    const scopes = await h.get('/scopes');
    expect(scopes.statusCode).toBe(200);
    expect(scopes.json().scopes).toMatchObject([{ scopeId: 'seed', enabled: false }]);
    const repositories = await h.get('/repositories');
    expect(repositories.statusCode).toBe(200);
    expect(repositories.json().repositories[0].scopes).toMatchObject([
      { scopeId: 'seed', enabled: false },
    ]);
    const enabled = await h.post('/scopes/settings', {
      scopeId: 'seed',
      expectedRevision: 1,
      settings: { enabled: true },
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json()).toMatchObject({ enabled: true, revision: 2 });
    for (const response of [scopes, repositories, enabled]) privateResponse(response);
  });

  it('rechecks session revocation after repository verification before committing', async () => {
    const h = await portalFixture();
    h.shared.verifyRepository = vi.fn(async (identity) => {
      h.auth.logout(cookieToken(h.identity.cookie));
      return identity;
    });
    const response = await h.post('/repositories/onboard', onboardInput);
    expect(response.statusCode).toBe(401);
    expect(h.shared.verifyRepository).toHaveBeenCalled();
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
    expect(h.store.getSharedScopeAuthorization(tenantId, 'owner/new', '10', '21')).toBeUndefined();
    privateResponse(response);
  });

  it('rechecks the repository allowlist after verification before committing', async () => {
    const h = await portalFixture();
    h.shared.verifyRepository = vi.fn(async (identity) => {
      h.portal.allowedOrgs = [];
      h.portal.allowedRepos = ['owner/existing'];
      return identity;
    });
    const response = await h.post('/repositories/onboard', onboardInput);
    expect(response.statusCode).toBe(403);
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
    expect(h.store.getSharedScopeAuthorization(tenantId, 'owner/new', '10', '21')).toBeUndefined();
    privateResponse(response);
  });

  it('does not let an onboarding grant override current repository standing', async () => {
    const h = await portalFixture();
    expect((await h.post('/repositories/onboard', onboardInput)).statusCode).toBe(200);
    h.standing.newPermission = 'push';
    h.clock.advanceMs(1001);
    const scopes = await h.get('/scopes');
    expect(scopes.statusCode).toBe(200);
    expect(scopes.json().scopes.map((scope: { scopeId: string }) => scope.scopeId)).toEqual([
      'seed',
    ]);
    const settings = await h.post('/scopes/settings', {
      scopeId: 'owner/new',
      expectedRevision: 1,
      settings: { enabled: false },
    });
    const invite = await h.post('/invites/create', { scopeId: 'owner/new', allowedRoles: ['dev'] });
    expect(settings.statusCode).toBe(403);
    expect(invite.statusCode).toBe(403);
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toMatchObject({
      enabled: true,
      revision: 1,
    });
    for (const response of [scopes, settings, invite]) privateResponse(response);
  });

  it.each(['repository', 'configured'] as const)(
    'caches denied onboarding standing while retaining %s operator authority',
    async (authority) => {
      const h = await portalFixture(
        authority === 'configured'
          ? { permission: 'push', portal: { operatorLogins: ['octocat'] } }
          : {},
      );
      expect((await h.post('/repositories/onboard', onboardInput)).statusCode).toBe(200);
      h.standing.newPermission = 'none';
      h.fetch.mockClear();
      const checked = await h.get('/scopes');
      expect(checked.statusCode).toBe(200);
      expect(h.fetch).toHaveBeenCalledTimes(3);
      const me = await h.auth.me(cookieToken(h.identity.cookie));
      expect(me.authorizedScopeIds).toEqual(['seed']);
      expect(h.fetch).toHaveBeenCalledTimes(3);
      h.fetch.mockClear();
      h.fetch.mockImplementation(async () => Response.json({}, { status: 503 }));
      const cached = await h.get('/scopes');
      expect(cached.statusCode).toBe(200);
      expect(h.fetch).not.toHaveBeenCalled();
      h.clock.advanceMs(1000);
      const expired = await h.get('/scopes');
      expect(expired.statusCode).toBe(503);
      expect(h.fetch).toHaveBeenCalledTimes(1);
      for (const response of [checked, cached, expired]) privateResponse(response);
    },
  );

  it('onboards using cookies alone and records the actual portal actor', async () => {
    const h = await portalFixture();
    const listed = await h.get('/repositories');
    expect(listed.statusCode).toBe(200);
    expect(
      listed.json().repositories.map((repository: { repoScope: string }) => repository.repoScope),
    ).toEqual(['owner/existing', 'owner/new']);
    const created = await h.post('/repositories/onboard', onboardInput);
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ scopeId: 'owner/new', revision: 1 });
    expect(h.store.getSharedScopeAuthorization(tenantId, 'owner/new', '10', '21')).toMatchObject({
      operatorUserId: '123',
      automationCredentialId: 'automation',
    });
    const labels = await h.get('/repositories/labels?scopeId=owner%2Fnew');
    expect(labels.statusCode).toBe(200);
    const ensured = await h.post('/repositories/labels/ensure', {
      scopeId: 'owner/new',
      name: 'approved',
    });
    expect(ensured.statusCode).toBe(200);
    const updated = await h.post('/scopes/settings', {
      scopeId: 'owner/new',
      expectedRevision: 1,
      settings: { maxConcurrent: 3 },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ scopeId: 'owner/new', revision: 2, maxConcurrent: 3 });
    const invite = await h.post('/invites/create', { scopeId: 'owner/new', allowedRoles: ['dev'] });
    expect(invite.statusCode).toBe(200);
    expect(invite.json()).toMatchObject({
      invite: { createdByActorId: '123', scopeId: 'owner/new' },
    });
    expect(invite.json().inviteCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
    h.operator.scopeIds.push('owner/new');
    h.operator.repositories.push({ installationId: '10', repositoryId: '21' });
    const audit = await h.app.inject({
      url: '/v1/factory/audit/tail',
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(audit.statusCode).toBe(200);
    expect(audit.json().events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'repository_onboard',
          actorUserId: '123',
          outcome: 'applied',
        }),
        expect.objectContaining({
          action: 'invite_create',
          actorUserId: '123',
          outcome: 'applied',
        }),
      ]),
    );
    for (const response of [listed, created, labels, ensured, updated, invite, audit])
      privateResponse(response);
    expect(h.shared.credentials.map(({ id }) => id)).toEqual([
      'operator',
      'automation',
      'contributor',
    ]);
  });
});
