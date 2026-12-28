import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SharedPortalConfiguration } from '../../src/config/shared-file';
import { FakeClock } from '../../src/domain/clock';
import type { SharedConfiguration, SharedScopeRecord } from '../../src/domain/shared';
import { PortalAuthService, type PortalRepositoryPermission } from '../../src/services/portal-auth';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';

const tenantId = 'shared:portal-auth';
const scopeId = 'owner/repo';
const standingTtl = 1_000;
const sessionTtl = 60_000;
const stores: SqliteStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function cookieToken(cookie: string): string {
  return cookie.split(';')[0]!.split('=')[1]!;
}

function fixture(storage: 'memory' | 'sqlite', overrides: Partial<SharedPortalConfiguration> = {}) {
  const database = new Database(':memory:');
  const store = new SqliteStore(':memory:', () => database);
  stores.push(store);
  const clock = new FakeClock();
  const shared: SharedConfiguration = {
    collaborationId: 'portal-auth',
    keyId: 'portal-auth',
    replayKey: Buffer.alloc(32, 1),
    credentials: [],
    verifyRepository: async (repository) => repository,
  };
  const portal: SharedPortalConfiguration = {
    githubClientId: 'portal-client',
    sessionSigningKey: Buffer.alloc(32, 2),
    standingVerifyTtlMs: standingTtl,
    sessionTtlMs: sessionTtl,
    ...overrides,
  };
  const github: {
    login: string;
    permission: PortalRepositoryPermission | 'none';
    userStatus: number;
    onUser?: () => void;
    onRepository?: () => void;
  } = { login: 'octocat', permission: 'admin', userStatus: 200 };
  const fetch = vi.fn(async (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path === '/login/oauth/access_token')
      return Response.json({ access_token: 'github-test-token' });
    if (path === '/login/device/code')
      return Response.json({
        device_code: 'github-device-code',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://github.com/login/device',
        expires_in: 600,
        interval: 5,
      });
    if (path === '/user') {
      github.onUser?.();
      return Response.json(
        { id: 123, login: github.login, type: 'User' },
        { status: github.userStatus },
      );
    }
    if (path === '/repos/owner/repo') {
      github.onRepository?.();
      return Response.json({
        id: 456,
        full_name: scopeId,
        permissions: { pull: true, [github.permission]: true },
      });
    }
    if (path === `/repos/owner/repo/collaborators/${github.login}/permission`)
      return github.permission === 'none'
        ? Response.json({}, { status: 404 })
        : Response.json({ permission: github.permission, user: { login: github.login } });
    throw new Error(`unexpected GitHub request: ${path}`);
  });
  const authOptions = {
    shared,
    portal,
    store,
    ...(storage === 'sqlite' ? { database } : {}),
    clock,
    fetch,
    coordinatorUrl: 'https://factory.example',
  };
  const auth = new PortalAuthService(authOptions);
  store.insertTenant({ id: tenantId, name: tenantId, createdAt: clock.now().toISOString() });
  function putScope(enabled: boolean, changes: Partial<SharedScopeRecord> = {}) {
    store.putSharedScope({
      tenantId,
      scopeId,
      integrationId: 'github-app:1',
      installationId: '1',
      repositoryId: '456',
      owner: 'owner',
      repository: 'repo',
      eligibleLabel: 'postbox',
      allowedPoolIds: [],
      plannerPoolIds: [],
      requiredChecks: [],
      maxConcurrent: 1,
      enabled,
      acceptedDesignReceiptId: 'design',
      revision: 1,
      createdAt: clock.now().toISOString(),
      updatedAt: clock.now().toISOString(),
      ...changes,
    });
  }
  async function login() {
    const start = auth.startOAuth();
    return auth.completeOAuthCallback({
      code: 'oauth-code',
      state: start.state,
      cookieToken: cookieToken(start.cookie),
    });
  }
  return {
    auth,
    clock,
    fetch,
    github,
    login,
    portal,
    putScope,
    store,
    reload: () => new PortalAuthService(authOptions),
  };
}

describe.each(['memory', 'sqlite'] as const)('portal standing (%s sessions)', (storage) => {
  it('persists completed denied onboarding checks separately from granted scopes', async () => {
    const h = fixture(storage, { operatorLogins: ['octocat'] });
    const result = await h.login();
    const cookie = cookieToken(result.cookie);
    h.putScope(true);
    const now = h.clock.now().toISOString();
    h.store.putSharedScopeAuthorization({
      tenantId,
      scopeId,
      installationId: '1',
      repositoryId: '456',
      operatorUserId: '123',
      automationCredentialId: 'automation',
      acceptedDesignReceiptId: 'design',
      requestId: 'onboard',
      correlationId: 'onboard',
      createdAt: now,
      updatedAt: now,
    });
    // A failed sweep must remain due, even though the ordinary TTL has not elapsed.
    h.github.userStatus = 503;
    await expect(h.auth.me(cookie)).rejects.toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
    h.github.userStatus = 200;
    h.github.permission = 'none';
    h.fetch.mockClear();
    await expect(h.auth.me(cookie)).resolves.toMatchObject({ role: 'operator', scopes: [] });
    expect(h.fetch).toHaveBeenCalledTimes(3);
    // SQLite reload must retain the negative check; it is not just process-local state.
    const auth = storage === 'sqlite' ? h.reload() : h.auth;
    h.github.userStatus = 503;
    h.fetch.mockClear();
    await expect(auth.me(cookie)).resolves.toMatchObject({ role: 'operator', scopes: [] });
    expect(h.fetch).not.toHaveBeenCalled();
    h.clock.advanceMs(standingTtl);
    await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
    expect(h.fetch).toHaveBeenCalledTimes(1);
    h.github.userStatus = 200;
    h.github.permission = 'admin';
    await expect(auth.me(cookie)).resolves.toMatchObject({ authorizedScopeIds: [scopeId] });
  });

  it.each(['oauth', 'device'] as const)(
    'admits a configured operator through %s with no scopes and refreshes without extending expiry',
    async (flow) => {
      const { auth, clock, fetch, login } = fixture(storage, { operatorLogins: ['OcToCaT'] });
      const result =
        flow === 'oauth'
          ? await login()
          : await auth.pollDeviceFlow((await auth.startDeviceFlow()).deviceCode);
      expect(result).toMatchObject({ role: 'operator', scopes: [], authorizedScopeIds: [] });
      if (!('cookie' in result)) throw new Error('device authorization did not complete');
      const cookie = cookieToken(result.cookie);
      const calls = fetch.mock.calls.length;
      await expect(auth.me(cookie)).resolves.toMatchObject({
        role: 'operator',
        authorizedScopeIds: [],
        csrfToken: result.csrfToken,
      });
      expect(fetch).toHaveBeenCalledTimes(calls);
      clock.advanceMs(standingTtl);
      await expect(auth.me(cookie)).resolves.toMatchObject({
        role: 'operator',
        scopes: [],
        expiresAt: result.expiresAt,
        verifiedAt: clock.now().toISOString(),
      });
      expect(fetch).toHaveBeenCalledTimes(calls + 1);
    },
  );

  it('rejects an unconfigured user when no scopes exist', async () => {
    const { login } = fixture(storage, { operatorLogins: ['someone-else'] });
    await expect(login()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it.each(['admin', 'maintain'] as const)(
    'retains %s authority through disabling the last scope, fresh login, refresh and re-enablement',
    async (permission) => {
      const { auth, clock, github, login, putScope } = fixture(storage);
      github.permission = permission;
      putScope(true);
      const result = await login();
      const cookie = cookieToken(result.cookie);
      const expected = {
        role: 'operator',
        authorizedScopeIds: [scopeId],
        scopes: [{ scopeId, owner: 'owner', repository: 'repo', permission }],
      };
      putScope(false);
      await expect(auth.me(cookie)).resolves.toMatchObject(expected);
      await expect(login()).resolves.toMatchObject(expected);
      clock.advanceMs(standingTtl);
      await expect(auth.me(cookie)).resolves.toMatchObject(expected);
      putScope(true);
      clock.advanceMs(standingTtl);
      await expect(auth.me(cookie)).resolves.toMatchObject({
        ...expected,
        expiresAt: result.expiresAt,
      });
    },
  );

  it('retains a configured operator when disabling its last contributor scope', async () => {
    const { auth, clock, github, login, putScope } = fixture(storage, {
      operatorLogins: ['octocat'],
    });
    github.permission = 'push';
    putScope(true);
    const cookie = cookieToken((await login()).cookie);
    putScope(false);
    await expect(auth.me(cookie)).resolves.toMatchObject({ role: 'operator', scopes: [] });
    clock.advanceMs(standingTtl);
    await expect(auth.me(cookie)).resolves.toMatchObject({ role: 'operator', scopes: [] });
    putScope(true);
    clock.advanceMs(standingTtl);
    await expect(auth.me(cookie)).resolves.toMatchObject({
      role: 'operator',
      authorizedScopeIds: [scopeId],
    });
  });

  it.each(['push', 'triage', 'read'] as const)(
    'denies disabled scopes to a %s contributor and does not revive its session on re-enablement',
    async (permission) => {
      const { auth, github, login, putScope } = fixture(storage);
      github.permission = permission;
      putScope(true);
      const cookie = cookieToken((await login()).cookie);
      putScope(false);
      await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(login()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      putScope(true);
      await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      await expect(login()).resolves.toMatchObject({
        role: 'contributor',
        authorizedScopeIds: [scopeId],
      });
    },
  );

  it('omits disabled contributor scopes from an otherwise valid session', async () => {
    const { auth, clock, github, login, putScope } = fixture(storage);
    github.permission = 'push';
    putScope(true);
    putScope(true, { scopeId: 'another-scope' });
    const cookie = cookieToken((await login()).cookie);
    putScope(false);
    const expected = { role: 'contributor', authorizedScopeIds: ['another-scope'] };
    await expect(auth.me(cookie)).resolves.toMatchObject(expected);
    await expect(login()).resolves.toMatchObject(expected);
    clock.advanceMs(standingTtl);
    await expect(auth.me(cookie)).resolves.toMatchObject(expected);
  });

  it.each([
    ['admin', 'push'],
    ['maintain', 'read'],
    ['admin', 'none'],
  ] as const)(
    'revokes disabled-scope authority when refresh changes %s standing to %s',
    async (before, after) => {
      const { auth, clock, github, login, putScope } = fixture(storage);
      github.permission = before;
      putScope(false);
      const cookie = cookieToken((await login()).cookie);
      github.permission = after;
      clock.advanceMs(standingTtl);
      await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      github.permission = before;
      putScope(true);
      await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    },
  );

  it('demotes an operator who retains contributor standing on an enabled scope', async () => {
    const { auth, clock, github, login, putScope } = fixture(storage);
    putScope(true);
    const cookie = cookieToken((await login()).cookie);
    github.permission = 'push';
    clock.advanceMs(standingTtl);
    await expect(auth.me(cookie)).resolves.toMatchObject({
      role: 'contributor',
      authorizedScopeIds: [scopeId],
      scopes: [{ permission: 'push' }],
    });
  });

  it.each(['configuration', 'login'] as const)(
    'revokes an empty-scope operator when its current %s no longer grants authority',
    async (change) => {
      const { auth, clock, github, login, portal } = fixture(storage, {
        operatorLogins: ['octocat'],
      });
      const cookie = cookieToken((await login()).cookie);
      if (change === 'configuration') portal.operatorLogins = [];
      else github.login = 'renamed-user';
      clock.advanceMs(standingTtl);
      await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      portal.operatorLogins = ['octocat', 'renamed-user'];
      await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    },
  );

  it('keeps disabled repository authority inside the portal allowlists', async () => {
    const { login, portal, putScope } = fixture(storage, { allowedRepos: ['elsewhere/repo'] });
    putScope(false);
    await expect(login()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    portal.allowedRepos = ['OWNER/REPO'];
    await expect(login()).resolves.toMatchObject({
      role: 'operator',
      authorizedScopeIds: [scopeId],
    });
    portal.allowedRepos = [];
    portal.allowedOrgs = ['OWNER'];
    await expect(login()).resolves.toMatchObject({
      role: 'operator',
      authorizedScopeIds: [scopeId],
    });
  });

  it('rechecks disabled-scope admission after the GitHub request', async () => {
    const { github, login, putScope } = fixture(storage);
    putScope(true);
    github.permission = 'push';
    github.onRepository = () => putScope(false);
    await expect(login()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    github.permission = 'maintain';
    await expect(login()).resolves.toMatchObject({
      role: 'operator',
      authorizedScopeIds: [scopeId],
    });
  });

  it.each(['expiry', 'logout', 'credential'] as const)(
    'preserves %s denial for an operator with no scopes',
    async (reason) => {
      const { auth, clock, github, login } = fixture(storage, { operatorLogins: ['octocat'] });
      const cookie = cookieToken((await login()).cookie);
      if (reason === 'expiry') clock.advanceMs(sessionTtl);
      else if (reason === 'logout') {
        expect(auth.logout(cookie)).toBe(true);
        expect(auth.logout(cookie)).toBe(false);
      } else {
        github.userStatus = 401;
        clock.advanceMs(standingTtl);
      }
      await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      github.userStatus = 200;
      await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    },
  );

  it('does not refresh an empty-scope operator session logged out during GitHub verification', async () => {
    const { auth, clock, github, login } = fixture(storage, { operatorLogins: ['octocat'] });
    const cookie = cookieToken((await login()).cookie);
    clock.advanceMs(standingTtl);
    github.onUser = () => {
      expect(auth.logout(cookie)).toBe(true);
    };
    await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    github.onUser = undefined;
    await expect(auth.me(cookie)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});
