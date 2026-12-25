import { runInNewContext } from 'node:vm';
import Fastify, { type LightMyRequestResponse } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  credentialPlaneContract,
  type ManagedOAuthAccountView,
  type VaultKeyView,
} from '../../src/contracts/credential-plane';
import type { MissionControlResponse } from '../../src/contracts/mission-control';
import { PostboxError, httpStatusForCode } from '../../src/domain/errors';
import { registerCredentialPortalRoutes } from '../../src/http/routes/credential-portal';
import {
  FACTORY_PORTAL_CONTROLLER_SCRIPT,
  FACTORY_PORTAL_IDENTITY_HTML,
  FACTORY_PORTAL_NAVIGATION_HTML,
  FACTORY_PORTAL_VIEWS_HTML,
  type FactoryPortalController,
} from '../../src/http/routes/factory-portal-views';
import type { ClaudexorManager } from '../../src/services/claudexor-manager';
import type { KeyVaultService } from '../../src/services/key-vault';
import type { PortalMeResponse } from '../../src/services/portal-auth';

const identity = {
  githubLogin: 'octocat',
  role: 'contributor',
  csrfToken: 'SECRET-CSRF',
  scopes: [],
  verifiedAt: '2026-12-25T10:00:00Z',
  expiresAt: '2026-12-26T10:00:00Z',
};
const key: VaultKeyView = {
  keyId: 'key-1',
  provider: 'openai',
  label: '<img src=x onerror=alert(1)>',
  ownerGithubUserId: '123',
  ownerGithubLogin: 'octocat',
  fingerprint: 'sha256:abcd',
  status: 'cooldown',
  dailyBudgetUsd: 12,
  rpmCap: 30,
  spentTodayUsd: 2.5,
  spentDayUtc: '2026-12-25',
  cooldownUntil: '2026-12-25T11:00:00Z',
  lastErrorCode: null,
  createdAt: '2026-12-24T10:00:00Z',
  updatedAt: '2026-12-25T10:00:00Z',
};
const account: ManagedOAuthAccountView = {
  accountId: 'account-1',
  hostId: 'host-1',
  harness: 'codex',
  profileId: 'work',
  ownerGithubUserId: '123',
  ownerGithubLogin: 'octocat',
  enabled: false,
  quotaState: 'paused_limit',
  resetsAt: '2026-12-26T00:00:00Z',
  createdAt: '2026-12-24T10:00:00Z',
  updatedAt: '2026-12-25T10:00:00Z',
};
const host: MissionControlResponse['contributorPool'][number] = {
  nodeId: 'sanitized-node',
  userId: 'runner',
  githubLogin: null,
  hostLabel: '<b>Build Mac</b>',
  providers: ['codex'],
  roles: ['worker', 'reviewer'],
  busySlots: 1,
  maxSlots: 4,
  ramAvailableMb: null,
  state: 'online',
  quotaStates: [],
  activeAssignments: [],
  lastHeartbeatAt: '2026-12-25T10:00:00Z',
};

// A deliberately small DOM: dynamic HTML sinks fail instead of silently accepting markup.
class Element {
  hidden = false;
  className = '';
  value = '';
  children: Element[] = [];
  listeners = new Map<string, (event: { preventDefault(): void }) => unknown>();
  private text = '';
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('\n');
  }
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  set innerHTML(_value: string) {
    throw new Error('Resource data must use textContent');
  }
  setAttribute() {}
  appendChild(child: Element) {
    this.children.push(child);
  }
  addEventListener(type: string, listener: (event: { preventDefault(): void }) => unknown) {
    this.listeners.set(type, listener);
  }
  async dispatch(type: string) {
    await this.listeners.get(type)?.({ preventDefault() {} });
  }
}
function response(status: number, body: unknown = {}) {
  return { status, ok: status >= 200 && status < 300, json: vi.fn(async () => body) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}
async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}
function browser() {
  const elements = new Map<string, Element>();
  const html =
    FACTORY_PORTAL_IDENTITY_HTML + FACTORY_PORTAL_NAVIGATION_HTML + FACTORY_PORTAL_VIEWS_HTML;
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) elements.set(match[1]!, new Element());
  const node = (id: string) => {
    const found = elements.get(id);
    if (!found) throw new Error('Missing element: ' + id);
    return found;
  };
  const replies = new Map<string, () => Promise<ReturnType<typeof response>>>([
    ['/v1/portal/me', async () => response(200, identity)],
    ['/v1/portal/keys', async () => response(200, { keys: [key] })],
    ['/v1/portal/oauth-accounts', async () => response(200, { accounts: [account] })],
    ['/v1/portal/auth/logout', async () => response(200)],
  ]);
  const fetch = vi.fn(async (url: string, _init?: unknown) => {
    const reply = replies.get(url);
    if (!reply) throw new Error('Unexpected request: ' + url);
    return reply();
  });
  const setTimeout = vi.fn();
  const setInterval = vi.fn();
  const reload = vi.fn();
  const window = {} as { createFactoryPortalController(): FactoryPortalController };
  runInNewContext(FACTORY_PORTAL_CONTROLLER_SCRIPT, {
    window,
    document: {
      getElementById: (id: string) => elements.get(id),
      createElement: () => new Element(),
    },
    fetch,
    setTimeout,
    setInterval,
    clearTimeout: vi.fn(),
    location: { reload },
    URL,
  });
  const controller = window.createFactoryPortalController();
  return {
    controller,
    node,
    replies,
    fetch,
    setTimeout,
    setInterval,
    reload,
    text: () => [...elements.values()].map((element) => element.textContent).join('\n'),
    async openKeys() {
      controller.selectView('keys');
      await controller.loadMe();
      await flush();
    },
  };
}

const resources = [
  { name: 'keys', path: '/v1/portal/keys', field: 'keys', row: key, other: 'accounts' },
  {
    name: 'accounts',
    path: '/v1/portal/oauth-accounts',
    field: 'accounts',
    row: account,
    other: 'keys',
  },
] as const;

describe('Portal resource views', () => {
  it.each(['contributor', 'operator'] as const)(
    'renders the registered OAuth alias for a %s with the original route safeguards',
    async (role) => {
      const app = Fastify();
      const listAccounts = vi.fn(() => [
        { ...account, accessToken: 'SECRET-ACCESS', credentials: 'SECRET-PAYLOAD' },
      ]);
      const poolHealth = vi.fn(() => [
        {
          harness: 'codex',
          enabledAccounts: 0,
          pausedLimitAccounts: 1,
          earliestResetsAt: account.resetsAt,
        },
      ]);
      app.setErrorHandler((error: Error, _request, reply) => {
        return reply
          .status(error instanceof PostboxError ? httpStatusForCode[error.code] : 500)
          .send({ message: error.message });
      });
      registerCredentialPortalRoutes(app, {
        keyVault: { list: () => [key], getPoolHealth: () => [] } as unknown as KeyVaultService,
        claudexor: { listAccounts, poolHealth } as unknown as ClaudexorManager,
        sessionGuard: {
          async authenticate(request) {
            if (request.headers.cookie !== 'session=test')
              throw new PostboxError('UNAUTHENTICATED', 'session required');
            return {
              sessionId: 'session',
              githubUserId: account.ownerGithubUserId,
              githubLogin: identity.githubLogin,
              role,
            };
          },
        },
      });
      try {
        await app.ready();
        const client = browser();
        const reads: Array<Promise<LightMyRequestResponse>> = [];
        for (const resource of resources)
          client.replies.set(resource.path, async () => {
            const read = app.inject({ url: resource.path, headers: { cookie: 'session=test' } });
            reads.push(read);
            const result = await read;
            return response(result.statusCode, result.json());
          });
        await client.openKeys();
        const results = await Promise.all(reads);
        await flush();
        expect(results).toHaveLength(2);
        for (const result of results) {
          expect(result.statusCode).toBe(200);
          expect(result.headers['cache-control']).toBe('no-store');
          expect(result.body).not.toContain('SECRET-');
        }
        expect(client.node('factory-accounts-list').textContent).toContain(account.profileId);
        expect(client.node('factory-keys-list').textContent).toContain(key.label);
        const original = await app.inject({
          url: credentialPlaneContract.listAccounts.path,
          headers: { cookie: 'session=test' },
        });
        expect(original.statusCode).toBe(200);
        expect(results[1]!.json()).toEqual(original.json());
        if (role === 'contributor') {
          expect(listAccounts).toHaveBeenLastCalledWith({
            ownerGithubUserId: account.ownerGithubUserId,
          });
          expect(poolHealth).not.toHaveBeenCalled();
        } else {
          expect(listAccounts).toHaveBeenLastCalledWith();
          expect(poolHealth).toHaveBeenCalledTimes(2);
        }
        listAccounts.mockClear();
        for (const url of [
          credentialPlaneContract.listAccounts.path,
          '/v1/portal/oauth-accounts',
        ]) {
          const denied = await app.inject(url);
          expect(denied.statusCode).toBe(401);
          expect(denied.headers['cache-control']).toBe('no-store');
        }
        expect(listAccounts).not.toHaveBeenCalled();
        expect(
          (await app.inject({ method: 'POST', url: '/v1/portal/oauth-accounts' })).statusCode,
        ).toBe(404);
      } finally {
        await app.close();
      }
    },
  );

  it('waits for successful /me authentication and reads both services only on the Keys view', async () => {
    const client = browser();
    const pending = deferred<ReturnType<typeof response>>();
    client.replies.set('/v1/portal/me', () => pending.promise);
    client.controller.updateSnapshot({ ...identity, contributorPool: [host] });
    client.controller.selectView('keys');
    expect(client.fetch).not.toHaveBeenCalled();
    expect(client.node('factory-keys-status').textContent).toMatch(/sign in/i);
    const loading = client.controller.loadMe();
    await flush();
    expect(client.fetch.mock.calls.map(([url]) => url)).toEqual(['/v1/portal/me']);
    pending.resolve(response(200, identity));
    await loading;
    await flush();
    expect(client.fetch.mock.calls.map(([url]) => url)).toEqual([
      '/v1/portal/me',
      '/v1/portal/keys',
      '/v1/portal/oauth-accounts',
    ]);
    for (const { path } of resources)
      expect(client.fetch).toHaveBeenCalledWith(path, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
    client.controller.selectView('hosts');
    client.controller.selectView('keys');
    client.controller.updateSnapshot({ contributorPool: [] });
    expect(client.fetch).toHaveBeenCalledTimes(3);
    expect(client.setTimeout).not.toHaveBeenCalled();
    expect(client.setInterval).not.toHaveBeenCalled();
  });

  it('leaves both account URLs unavailable when only the key vault is configured', async () => {
    const app = Fastify();
    registerCredentialPortalRoutes(app, {
      keyVault: { list: () => [key] } as unknown as KeyVaultService,
      sessionGuard: {
        async authenticate() {
          return {
            sessionId: 'session',
            githubUserId: '123',
            githubLogin: identity.githubLogin,
            role: 'contributor',
          };
        },
      },
    });
    try {
      for (const url of [credentialPlaneContract.listAccounts.path, '/v1/portal/oauth-accounts']) {
        expect((await app.inject(url)).statusCode).toBe(404);
      }
      const keys = await app.inject('/v1/portal/keys');
      expect(keys.statusCode).toBe(200);
      expect(keys.json()).toEqual({ keys: [key] });
    } finally {
      await app.close();
    }
  });

  it('renders schema metadata as text while dropping raw credentials and unknown fields', async () => {
    const client = browser();
    const secrets = {
      apiKey: 'SECRET-API-KEY',
      accessToken: 'SECRET-ACCESS',
      refreshToken: 'SECRET-REFRESH',
      ciphertext: 'SECRET-CIPHERTEXT',
      iv: 'SECRET-IV',
      authTag: 'SECRET-TAG',
      credentials: { payload: 'SECRET-PAYLOAD' },
      unknown: 'SECRET-UNKNOWN',
    };
    client.replies.set('/v1/portal/keys', async () =>
      response(200, {
        keys: [{ ...key, ...secrets }],
        ...secrets,
        poolHealth: [{ ...secrets }],
      }),
    );
    client.replies.set('/v1/portal/oauth-accounts', async () =>
      response(200, {
        accounts: [{ ...account, ...secrets }],
        ...secrets,
      }),
    );
    await client.openKeys();
    const keys = client.node('factory-keys-list').textContent;
    for (const value of [key.label, key.provider, key.fingerprint, key.status, '12', '30', '2.5'])
      expect(keys).toContain(value);
    const accounts = client.node('factory-accounts-list').textContent;
    for (const value of [
      account.profileId,
      account.harness,
      account.hostId,
      account.quotaState,
      account.resetsAt!,
    ])
      expect(accounts).toContain(value);
    expect(accounts).toMatch(/disabled/i);
    expect(client.text()).not.toContain('SECRET-');
    expect(FACTORY_PORTAL_CONTROLLER_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
  });

  it.each(resources)(
    'shows independent empty results for $name',
    async ({ name, path, field, other }) => {
      const client = browser();
      client.replies.set(path, async () => response(200, { [field]: [] }));
      await client.openKeys();
      expect(client.node('factory-' + name + '-status').textContent).toMatch(
        /no .* (keys|accounts)/i,
      );
      expect(client.node('factory-' + name + '-list').children).toHaveLength(0);
      expect(client.node('factory-' + other + '-list').children).toHaveLength(1);
    },
  );

  for (const resource of resources) {
    it.each([404, 405, 422, 501, 503])(
      `isolates ${resource.name} HTTP %s failures from the other service`,
      async (status) => {
        const client = browser();
        const failure = response(status, {
          message: 'SECRET-UPSTREAM',
          code: 'UNSUPPORTED_CAPABILITY',
        });
        client.replies.set(resource.path, async () => failure);
        await client.openKeys();
        expect(client.node('factory-' + resource.name + '-status').textContent).toMatch(
          /unavailable|not supported|cannot/i,
        );
        expect(client.node('factory-' + resource.name + '-list').children).toHaveLength(0);
        expect(client.node('factory-' + resource.other + '-list').children).toHaveLength(1);
        expect(client.node('factory-badge-login').textContent).toBe('octocat');
        expect(failure.json).not.toHaveBeenCalled();
        expect(client.text()).not.toContain('SECRET-');
      },
    );
    it(`isolates ${resource.name} connection failures`, async () => {
      const client = browser();
      client.replies.set(resource.path, async () => {
        throw new Error('SECRET-CONNECTION');
      });
      await client.openKeys();
      expect(client.node('factory-' + resource.name + '-status').textContent).toMatch(
        /cannot reach|connection/i,
      );
      expect(client.node('factory-' + resource.other + '-list').children).toHaveLength(1);
      expect(client.text()).not.toContain('SECRET-');
    });
    it(`isolates malformed ${resource.name} JSON`, async () => {
      const client = browser();
      client.replies.set(resource.path, async () => ({
        ...response(200),
        json: vi.fn(async () => {
          throw new Error('SECRET-JSON');
        }),
      }));
      await client.openKeys();
      expect(client.node('factory-' + resource.name + '-status').textContent).toMatch(
        /unsupported/i,
      );
      expect(client.node('factory-' + resource.other + '-list').children).toHaveLength(1);
      expect(client.text()).not.toContain('SECRET-');
    });
    it.each([
      null,
      [],
      { data: [] },
      { keys: null, accounts: null },
      { keys: [null], accounts: [null] },
    ])(
      `rejects unsupported ${resource.name} response shapes without dumping them`,
      async (body) => {
        const client = browser();
        client.replies.set(resource.path, async () => response(200, body));
        await client.openKeys();
        expect(client.node('factory-' + resource.name + '-status').textContent).toMatch(
          /unavailable|unsupported/i,
        );
        expect(client.node('factory-' + resource.name + '-list').children).toHaveLength(0);
        expect(client.node('factory-' + resource.other + '-list').children).toHaveLength(1);
      },
    );
  }

  it('does not wait for one resource before rendering the other', async () => {
    const client = browser();
    const pending = deferred<ReturnType<typeof response>>();
    client.replies.set('/v1/portal/keys', () => pending.promise);
    await client.openKeys();
    expect(client.node('factory-keys-status').textContent).toMatch(/loading/i);
    expect(client.node('factory-accounts-list').children).toHaveLength(1);
    pending.resolve(response(200, { keys: [] }));
    await flush();
    expect(client.node('factory-keys-status').textContent).toMatch(/no .*keys/i);
  });

  it.each(['response', 'json'] as const)(
    'coalesces slow identity %s across repeated snapshot polls and renders the resolved session',
    async (stage) => {
      const client = browser();
      const pendingResponse = deferred<ReturnType<typeof response>>();
      const pendingJson = deferred<unknown>();
      client.replies.set('/v1/portal/me', () =>
        stage === 'response'
          ? pendingResponse.promise
          : Promise.resolve({ ...response(200), json: vi.fn(() => pendingJson.promise) }),
      );
      const loading = client.controller.loadMe();
      await flush();
      for (let poll = 0; poll < 4; poll++) {
        expect(client.controller.loadMe()).toBe(loading);
        client.controller.updateSnapshot({ contributorPool: [host], poll });
        await flush();
        expect(client.node('factory-panel-signin').hidden).toBe(false);
      }
      expect(client.fetch.mock.calls.map(([url]) => url)).toEqual(['/v1/portal/me']);
      pendingResponse.resolve(response(200, identity));
      pendingJson.resolve(identity);
      await loading;
      expect(client.node('factory-panel-signin').hidden).toBe(true);
      expect(client.node('factory-panel-session').hidden).toBe(false);
      expect(client.node('factory-badge-login').textContent).toBe(identity.githubLogin);
      client.controller.selectView('hosts');
      expect(client.node('factory-hosts-list').textContent).toContain(host.hostLabel);

      client.replies.set('/v1/portal/me', async () => response(401));
      const next = client.controller.loadMe();
      expect(next).not.toBe(loading);
      await next;
      expect(client.node('factory-badge-login').textContent).toBe('');
      expect(client.fetch.mock.calls.map(([url]) => url)).toEqual([
        '/v1/portal/me',
        '/v1/portal/me',
      ]);
    },
  );

  it.each(
    resources.flatMap((resource) =>
      (['response', 'json'] as const).map((stage) => ({ ...resource, stage })),
    ),
  )(
    'retains slow $name $stage across unchanged identity polls',
    async ({ path, name, field, row, stage }) => {
      const client = browser();
      const pendingResponse = deferred<ReturnType<typeof response>>();
      const pendingJson = deferred<unknown>();
      client.replies.set(path, () =>
        stage === 'response'
          ? pendingResponse.promise
          : Promise.resolve({ ...response(200), json: vi.fn(() => pendingJson.promise) }),
      );
      await client.openKeys();
      for (let poll = 0; poll < 4; poll++) {
        client.replies.set('/v1/portal/me', async () =>
          response(200, { ...identity, verifiedAt: `2026-12-25T10:0${poll}:00Z` }),
        );
        await client.controller.loadMe();
        client.controller.updateSnapshot({ contributorPool: [host] });
      }
      expect(client.fetch.mock.calls.filter(([url]) => url === path)).toHaveLength(1);
      pendingResponse.resolve(response(200, { [field]: [row] }));
      pendingJson.resolve({ [field]: [row] });
      await flush();
      expect(client.node('factory-' + name + '-list').children).toHaveLength(1);
      expect(client.node('factory-' + name + '-status').textContent).toBe('');
    },
  );

  it('accepts a slow resource response while an unchanged identity check is pending', async () => {
    const client = browser();
    const pendingKeys = deferred<ReturnType<typeof response>>();
    client.replies.set('/v1/portal/keys', () => pendingKeys.promise);
    await client.openKeys();
    const pendingIdentity = deferred<ReturnType<typeof response>>();
    client.replies.set('/v1/portal/me', () => pendingIdentity.promise);
    const checking = client.controller.loadMe();
    pendingKeys.resolve(response(200, { keys: [key] }));
    await flush();
    pendingIdentity.resolve(response(200, identity));
    await checking;
    expect(client.node('factory-keys-list').textContent).toContain(key.label);
    expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/keys')).toHaveLength(1);
  });

  it.each([401, 403, 404, 422, 500, 'offline'] as const)(
    'clears all authenticated content when /me becomes %s',
    async (status) => {
      const client = browser();
      await client.openKeys();
      client.controller.updateSnapshot({ contributorPool: [host] });
      client.controller.selectView('hosts');
      expect(client.node('factory-hosts-list').textContent).toContain(host.hostLabel);
      client.replies.set('/v1/portal/me', async () => {
        if (status === 'offline') throw new Error('SECRET-CONNECTION');
        return response(status);
      });
      await client.controller.loadMe();
      for (const name of ['keys', 'accounts', 'hosts']) {
        expect(client.node('factory-' + name + '-list').children).toHaveLength(0);
        expect(client.node('factory-' + name + '-status').textContent).toMatch(
          /sign in|unavailable/i,
        );
      }
      expect(client.node('factory-badge-login').textContent).toBe('');
      expect(client.text()).not.toContain(host.hostLabel);
      client.replies.set('/v1/portal/me', async () => response(200, identity));
      await client.controller.loadMe();
      expect(client.node('factory-hosts-status').textContent).toMatch(/unavailable/i);
      client.controller.selectView('keys');
      await flush();
      expect(client.node('factory-keys-list').children).toHaveLength(1);
    },
  );

  it.each(resources.flatMap((resource) => [401, 403].map((status) => ({ ...resource, status }))))(
    'invalidates the session when $name returns $status, including pending JSON',
    async ({ path, other, status }) => {
      const client = browser();
      const pending = deferred<ReturnType<typeof response>>();
      const pendingJson = deferred<unknown>();
      const sibling = resources.find((resource) => resource.name === other)!;
      client.replies.set(path, () => pending.promise);
      client.replies.set(sibling.path, async () => ({
        ...response(200),
        json: vi.fn(() => pendingJson.promise),
      }));
      await client.openKeys();
      client.controller.updateSnapshot({ contributorPool: [host] });
      pending.resolve(response(status));
      await flush();
      pendingJson.resolve({ [sibling.field]: [sibling.row] });
      await flush();
      for (const name of ['keys', 'accounts', 'hosts']) {
        expect(client.node('factory-' + name + '-list').children).toHaveLength(0);
        expect(client.node('factory-' + name + '-status').textContent).toMatch(/sign in/i);
      }
      expect(client.node('factory-badge-login').textContent).toBe('');
    },
  );

  it.each(['logout', 'logout-expired', 'expired', 'replaced'] as const)(
    'ignores stale resource responses after the session is %s',
    async (mode) => {
      const client = browser();
      const pending = deferred<ReturnType<typeof response>>();
      client.replies.set('/v1/portal/keys', () => pending.promise);
      await client.openKeys();
      client.controller.updateSnapshot({ contributorPool: [host] });
      if (mode === 'logout' || mode === 'logout-expired') {
        client.replies.set('/v1/portal/auth/logout', async () =>
          response(mode === 'logout' ? 200 : 401),
        );
        await client.node('factory-logout-form').dispatch('submit');
        for (const name of ['keys', 'accounts', 'hosts'])
          expect(client.node('factory-' + name + '-list').children).toHaveLength(0);
      } else {
        client.replies.set('/v1/portal/me', async () =>
          response(mode === 'expired' ? 401 : 200, { ...identity, githubLogin: 'next-user' }),
        );
        client.replies.set('/v1/portal/keys', async () => response(200, { keys: [] }));
        await client.controller.loadMe();
      }
      pending.resolve(response(200, { keys: [key] }));
      await flush();
      expect(client.node('factory-keys-list').children).toHaveLength(0);
      expect(client.node('factory-keys-status').textContent).toMatch(
        mode === 'replaced' ? /no .*keys/i : /sign in/i,
      );
    },
  );

  it.each(
    (['logout', 'logout-expired', 'keys-401', 'accounts-403'] as const).flatMap((mode) =>
      (['response', 'json'] as const).map((stage) => ({ mode, stage })),
    ),
  )(
    'invalidates pending identity $stage after $mode without clearing a newer check',
    async ({ mode, stage }) => {
      const client = browser();
      const expiredResource = deferred<ReturnType<typeof response>>();
      if (mode === 'keys-401') client.replies.set('/v1/portal/keys', () => expiredResource.promise);
      if (mode === 'accounts-403')
        client.replies.set('/v1/portal/oauth-accounts', () => expiredResource.promise);
      await client.openKeys();
      client.controller.updateSnapshot({ contributorPool: [host] });
      const pendingResponse = deferred<ReturnType<typeof response>>();
      const pendingJson = deferred<unknown>();
      client.replies.set('/v1/portal/me', () =>
        stage === 'response'
          ? pendingResponse.promise
          : Promise.resolve({ ...response(200), json: vi.fn(() => pendingJson.promise) }),
      );
      const stale = client.controller.loadMe();
      await flush();
      if (mode === 'logout' || mode === 'logout-expired') {
        client.replies.set('/v1/portal/auth/logout', async () =>
          response(mode === 'logout' ? 200 : 401),
        );
        await client.node('factory-logout-form').dispatch('submit');
      } else {
        expiredResource.resolve(response(mode === 'keys-401' ? 401 : 403));
        await flush();
      }
      client.controller.selectView('factory');
      expect(client.node('factory-panel-signin').hidden).toBe(false);
      expect(client.node('factory-badge-login').textContent).toBe('');
      for (const name of ['keys', 'accounts', 'hosts'])
        expect(client.node('factory-' + name + '-list').children).toHaveLength(0);

      const freshResponse = deferred<ReturnType<typeof response>>();
      client.replies.set('/v1/portal/me', () => freshResponse.promise);
      const fresh = client.controller.loadMe();
      expect(fresh).not.toBe(stale);
      pendingResponse.resolve(response(200, identity));
      pendingJson.resolve(identity);
      await stale;
      expect(client.node('factory-panel-signin').hidden).toBe(false);
      expect(client.node('factory-badge-login').textContent).toBe('');
      expect(client.controller.loadMe()).toBe(fresh);
      freshResponse.resolve(response(200, { ...identity, githubLogin: 'next-user' }));
      await fresh;
      expect(client.node('factory-badge-login').textContent).toBe('next-user');
      expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(3);
    },
  );

  it('rechecks identity after device sign-in and ignores a pending pre-login 401', async () => {
    const client = browser();
    const beforeLogin = deferred<ReturnType<typeof response>>();
    client.replies.set('/v1/portal/me', () => beforeLogin.promise);
    const stale = client.controller.loadMe();
    const afterLogin = deferred<ReturnType<typeof response>>();
    client.replies.set('/v1/portal/me', () => afterLogin.promise);
    let deviceRequests = 0;
    client.replies.set('/v1/portal/auth/device', async () =>
      response(
        200,
        deviceRequests++ === 0
          ? {
              deviceCode: 'device-code',
              userCode: 'CODE',
              verificationUri: 'https://github.com/login/device',
              interval: 5,
            }
          : { status: 'authorized' },
      ),
    );
    await client.node('factory-btn-device').dispatch('click');
    await flush();
    expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(2);
    const fresh = client.controller.loadMe();
    expect(fresh).not.toBe(stale);
    beforeLogin.resolve(response(401));
    await stale;
    expect(client.controller.loadMe()).toBe(fresh);
    afterLogin.resolve(response(200, identity));
    await fresh;
    expect(client.node('factory-panel-signin').hidden).toBe(true);
    expect(client.node('factory-panel-session').hidden).toBe(false);
    expect(client.node('factory-badge-login').textContent).toBe(identity.githubLogin);
    expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(2);
    expect(client.reload).not.toHaveBeenCalled();
  });

  it('renders host snapshot updates as allowlisted text, without host requests or timers', async () => {
    const client = browser();
    client.controller.selectView('hosts');
    client.controller.updateSnapshot({ contributorPool: [host], role: 'operator' });
    expect(client.node('factory-hosts-status').textContent).toMatch(/sign in/i);
    expect(client.node('factory-hosts-list').children).toHaveLength(0);
    await client.controller.loadMe();
    const list = client.node('factory-hosts-list');
    for (const value of [host.hostLabel, 'worker', 'reviewer', 'codex', '1 / 4', 'online'])
      expect(list.textContent).toContain(value);
    client.controller.updateSnapshot({
      contributorPool: [
        {
          ...host,
          hostLabel: 'Updated host',
          state: 'draining',
          busySlots: 0,
          credentials: 'SECRET-HOST',
          enrollmentToken: 'SECRET-ENROLL',
          activeAssignments: [{ payload: 'SECRET-ASSIGNMENT' }],
        },
      ],
    });
    expect(list.children).toHaveLength(1);
    expect(list.textContent).toContain('Updated host');
    expect(list.textContent).toContain('draining');
    expect(list.textContent).toContain('0 / 4');
    expect(list.textContent).not.toContain(host.hostLabel);
    expect(client.text()).not.toContain('SECRET-');
    client.controller.selectView('factory');
    client.controller.updateSnapshot({ contributorPool: [{ ...host, hostLabel: 'Latest host' }] });
    client.controller.selectView('hosts');
    expect(list.textContent).toContain('Latest host');
    expect(client.fetch.mock.calls.map(([url]) => url)).toEqual(['/v1/portal/me']);
    expect(client.setTimeout).not.toHaveBeenCalled();
    expect(client.setInterval).not.toHaveBeenCalled();
    expect(FACTORY_PORTAL_VIEWS_HTML).toContain('postbox enroll');
    expect(FACTORY_PORTAL_VIEWS_HTML).not.toContain('Spec 056');
  });

  it.each([null, {}, { contributorPool: null }, { contributorPool: [null] }])(
    'shows an unavailable host snapshot without stale hosts: %j',
    async (snapshot) => {
      const client = browser();
      await client.controller.loadMe();
      client.controller.selectView('hosts');
      client.controller.updateSnapshot({ contributorPool: [host] });
      client.controller.updateSnapshot(snapshot);
      expect(client.node('factory-hosts-list').children).toHaveLength(0);
      expect(client.node('factory-hosts-status').textContent).toMatch(/unavailable/i);
    },
  );

  const authorizedIdentity: PortalMeResponse = {
    ...identity,
    githubUserId: '123',
    role: 'operator',
    authorizedScopeIds: ['scope-a', 'scope-b'],
    scopes: [
      { scopeId: 'scope-a', owner: 'owner', repository: 'repo-a', permission: 'admin' },
      { scopeId: 'scope-b', owner: 'owner', repository: 'repo-b', permission: 'push' },
    ],
  };
  it.each([
    { change: 'role reduction', next: { ...authorizedIdentity, role: 'contributor' } },
    {
      change: 'removed scope',
      next: {
        ...authorizedIdentity,
        scopes: authorizedIdentity.scopes.slice(0, 1),
        authorizedScopeIds: ['scope-a'],
      },
    },
    {
      change: 'reduced repository permission',
      next: {
        ...authorizedIdentity,
        scopes: authorizedIdentity.scopes.map((scope) => ({ ...scope, permission: 'read' })),
      },
    },
    {
      change: 'authorized scope IDs',
      next: { ...authorizedIdentity, authorizedScopeIds: ['scope-a'] },
    },
    { change: 'user ID', next: { ...authorizedIdentity, githubUserId: '456' } },
  ])('invalidates cached hosts after a same-login $change', async ({ next }) => {
    const client = browser();
    client.replies.set('/v1/portal/me', async () => response(200, authorizedIdentity));
    await client.controller.loadMe();
    client.controller.updateSnapshot({ contributorPool: [host] });
    client.controller.selectView('hosts');
    expect(client.node('factory-hosts-list').textContent).toContain(host.hostLabel);
    const pending = deferred<ReturnType<typeof response>>();
    client.replies.set('/v1/portal/me', () => pending.promise);
    const refresh = client.controller.loadMe();
    client.controller.updateSnapshot({ contributorPool: [host] });
    pending.resolve(response(200, next));
    await refresh;
    expect(client.node('factory-badge-login').textContent).toBe(identity.githubLogin);
    expect(client.node('factory-hosts-list').children).toHaveLength(0);
    expect(client.node('factory-hosts-status').textContent).toMatch(/unavailable/i);
    client.controller.selectView('factory');
    client.controller.selectView('hosts');
    expect(client.node('factory-hosts-list').children).toHaveLength(0);
    client.controller.updateSnapshot({
      contributorPool: [{ ...host, hostLabel: 'Still authorized' }],
    });
    expect(client.node('factory-hosts-list').textContent).toContain('Still authorized');
    expect(client.node('factory-hosts-list').textContent).not.toContain(host.hostLabel);
    expect(client.fetch.mock.calls.map(([url]) => url)).toEqual(['/v1/portal/me', '/v1/portal/me']);
  });

  it('retains cached hosts when only session timestamps, CSRF, or scope ordering change', async () => {
    const client = browser();
    client.replies.set('/v1/portal/me', async () => response(200, authorizedIdentity));
    await client.controller.loadMe();
    client.controller.updateSnapshot({ contributorPool: [host] });
    client.controller.selectView('hosts');
    client.replies.set('/v1/portal/me', async () =>
      response(200, {
        ...authorizedIdentity,
        csrfToken: 'SECRET-REFRESHED-CSRF',
        verifiedAt: '2026-12-25T11:00:00Z',
        expiresAt: '2026-12-26T11:00:00Z',
        scopes: [...authorizedIdentity.scopes].reverse(),
        authorizedScopeIds: [...authorizedIdentity.authorizedScopeIds].reverse(),
      }),
    );
    await client.controller.loadMe();
    expect(client.node('factory-hosts-list').textContent).toContain(host.hostLabel);
    expect(client.text()).not.toContain('SECRET-');
  });

  it('distinguishes an empty pool from unavailable snapshots', async () => {
    const client = browser();
    await client.controller.loadMe();
    client.controller.selectView('hosts');
    client.controller.updateSnapshot({ contributorPool: [] });
    expect(client.node('factory-hosts-status').textContent).toMatch(/no .*hosts/i);
    expect(client.node('factory-hosts-list').children).toHaveLength(0);
  });
});
