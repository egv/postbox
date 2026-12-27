import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance, type InjectOptions } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostboxError, httpStatusForCode } from '../../src/domain/errors';
import { registerCredentialPortalRoutes } from '../../src/http/routes/credential-portal';
import { registerFactoryOperatorRoutes } from '../../src/http/routes/factory-operator';
import { registerFactoryPortalRoutes } from '../../src/http/routes/factory-portal';
import { registerPoolJoinRoutes } from '../../src/http/routes/pool-join';
import {
  PRIVATE_NO_STORE_HEADERS,
  applyPrivateNoStoreHeaders,
  firstHeaderValue,
  parseCookieHeader,
  readCookieToken,
} from '../../src/http/routes/portal-http';
import type { Services } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import type { KeyVaultService } from '../../src/services/key-vault';
import type { PoolInvitesService } from '../../src/services/pool-invites';
import type { PortalAuthService } from '../../src/services/portal-auth';

const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

// Match the shared listener's status mapping without a socket or external services.
function appFixture(): FastifyInstance {
  const app = Fastify({ bodyLimit: 1024 });
  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    const status =
      error instanceof PostboxError ? httpStatusForCode[error.code] : (error.statusCode ?? 500);
    return reply.status(status).send({ message: error.message });
  });
  apps.push(app);
  return app;
}

// Literal baseline captured on pre-refactor HEAD 4a62d22 after blockers
// #157, #172, #160 and #171 were confirmed closed and present in this checkout.
async function expectResponse(
  app: FastifyInstance,
  request: InjectOptions,
  status: number,
  nosniff = false,
) {
  const response = await app.inject(request);
  expect(response.statusCode, response.body).toBe(status);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['referrer-policy']).toBe('no-referrer');
  expect(response.headers['x-content-type-options']).toBe(nosniff ? 'nosniff' : undefined);
  return response;
}

const origin = 'https://factory.example';
const cookie = 'postbox_portal_session=session';
const mutationHeaders = { origin, cookie, 'x-csrf-token': 'csrf' };

describe('shared portal HTTP helpers', () => {
  it.each([undefined, '', '   ', '; ;', 'missing-equals; =missing-name;   =blank-name'])(
    'parses absent, empty and malformed cookie inputs %j',
    (header) => {
      expect(parseCookieHeader(header)).toEqual({});
    },
  );

  it('ignores malformed encodings while retaining valid pairs and empty values', () => {
    expect(
      parseCookieHeader(
        'bad=%ZZ; truncated=%E0%A4; dangling=%; empty=; blank=   ; token=hello%20world; equals=a=b; plus=a+b',
      ),
    ).toEqual({ empty: '', blank: '', token: 'hello world', equals: 'a=b', plus: 'a+b' });
  });

  it('trims pairs and retains the last valid value for duplicate names', () => {
    expect(parseCookieHeader(' token = first ; token=second%2Bvalue; token=%ZZ')).toEqual({
      token: 'second+value',
    });
  });

  it('treats cookie names as own data properties', () => {
    const cookies = parseCookieHeader('__proto__=value; constructor=another; toString=text');
    expect(Object.getPrototypeOf(cookies)).toBeNull();
    expect(cookies.__proto__).toBe('value');
    expect(cookies.constructor).toBe('another');
    expect(cookies.toString).toBe('text');
    expect(readCookieToken({ headers: {} }, 'toString')).toBeUndefined();
  });

  it.each([undefined, '', 'token=', 'token=  ', 'token=%ZZ', 'other=value'])(
    'returns no cookie token for absent, empty or malformed values %j',
    (header) => {
      expect(readCookieToken({ headers: { cookie: header } }, 'token')).toBeUndefined();
    },
  );

  it('reads and decodes the requested nonempty cookie token', () => {
    expect(
      readCookieToken({ headers: { cookie: 'bad=%ZZ; token=value%2Bpart%3D' } }, 'token'),
    ).toBe('value+part=');
  });

  it.each([
    [undefined, undefined],
    ['', ''],
    ['single', 'single'],
    [[], undefined],
    [['first', 'second'], 'first'],
    [['', 'second'], ''],
  ] satisfies Array<[string | string[] | undefined, string | undefined]>)(
    'extracts the first header value from %j',
    (value, expected) => {
      expect(firstHeaderValue(value)).toBe(expected);
    },
  );

  it('sets the fixed private headers and opts into nosniff per response', async () => {
    expect(PRIVATE_NO_STORE_HEADERS).toEqual({
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    });
    const app = appFixture();
    app.get('/default', (_request, reply) => applyPrivateNoStoreHeaders(reply).send({ ok: true }));
    app.get('/enabled', (_request, reply) =>
      applyPrivateNoStoreHeaders(reply, { nosniff: true }).send({ ok: true }),
    );
    app.get('/disabled', (_request, reply) =>
      applyPrivateNoStoreHeaders(reply, { nosniff: false }).send({ ok: true }),
    );
    await expectResponse(app, { url: '/default' }, 200);
    await expectResponse(app, { url: '/enabled' }, 200, true);
    await expectResponse(app, { url: '/disabled' }, 200);
    await expectResponse(app, { url: '/default' }, 200);
    expect(PRIVATE_NO_STORE_HEADERS).not.toHaveProperty('x-content-type-options');
  });
});

function portalFixture(configured = true) {
  const app = appFixture();
  const auth = {
    coordinatorOrigin: origin,
    startOAuth: () => ({
      authorizeUrl: 'https://github.example/login',
      state: 'state',
      cookie: 'state=state; HttpOnly; Secure',
    }),
    completeOAuthCallback: vi.fn(async () => ({
      githubLogin: 'alice',
      cookie: 'session=session; HttpOnly; Secure',
    })),
    me: vi.fn(async (token: string | undefined) => {
      if (!token) throw new PostboxError('UNAUTHENTICATED', 'session required');
      return { githubLogin: 'alice' };
    }),
    verifySessionCookie: () => ({ sessionId: 'session' }),
    csrfTokenFor: () => 'csrf',
    logout: vi.fn(),
  };
  registerFactoryPortalRoutes(
    app,
    configured ? { portalAuth: auth as unknown as PortalAuthService } : {},
  );
  return { app, auth };
}

describe('Factory Portal compatibility baseline', () => {
  it('preserves shell, login redirects, JSON callbacks and session responses', async () => {
    const { app, auth } = portalFixture();
    const shell = await expectResponse(app, { url: '/factory' }, 200, true);
    const inlineHash = (tag: string) => {
      const source = shell.body.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))![1]!;
      return createHash('sha256').update(source).digest('base64');
    };
    expect(shell.headers['content-security-policy']).toBe(
      `default-src 'none'; script-src 'sha256-${inlineHash('script')}'; style-src 'sha256-${inlineHash('style')}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
    );
    expect(shell.headers['content-type']).toBe('text/html; charset=utf-8');
    const redirect = await expectResponse(app, { url: '/v1/portal/auth/start' }, 302, true);
    expect(redirect.headers.location).toBe('https://github.example/login');
    expect(redirect.headers['set-cookie']).toBe('state=state; HttpOnly; Secure');
    await expectResponse(app, { url: '/v1/portal/auth/start?format=json' }, 200, true);
    const callback = await expectResponse(
      app,
      { url: '/v1/portal/auth/callback?code=code&state=state' },
      302,
      true,
    );
    expect(callback.headers.location).toBe('/factory');
    await expectResponse(
      app,
      {
        url: '/v1/portal/auth/callback?code=code&state=state',
        headers: {
          accept: 'application/json',
          cookie: 'bad=%ZZ; postbox_portal_oauth_state=state%2Btoken',
        },
      },
      200,
      true,
    );
    expect(auth.completeOAuthCallback).toHaveBeenLastCalledWith({
      code: 'code',
      state: 'state',
      cookieToken: 'state+token',
    });
    await expectResponse(
      app,
      { url: '/v1/portal/me', headers: { cookie: `malformed; bad=%ZZ; ${cookie}` } },
      200,
      true,
    );
    expect(auth.me).toHaveBeenCalledWith('session');
    await expectResponse(
      app,
      { method: 'POST', url: '/v1/portal/auth/logout', headers: mutationHeaders },
      200,
      true,
    );
  });

  it.each([
    [{ url: '/v1/portal/me' }, 401],
    [{ url: '/v1/portal/auth/callback' }, 400],
    [{ url: '/v1/portal/auth/callback?error=access_denied' }, 403],
    [{ url: '/v1/portal/auth/start?format=invalid' }, 400],
    [{ method: 'POST', url: '/v1/portal/auth/device', payload: { action: 'start' } }, 403],
    [
      {
        method: 'POST',
        url: '/v1/portal/auth/device',
        headers: { origin },
        payload: { action: 'poll' },
      },
      400,
    ],
    [{ method: 'POST', url: '/v1/portal/auth/logout', headers: { origin } }, 401],
    [{ method: 'POST', url: '/v1/portal/auth/logout', headers: { origin, cookie } }, 403],
  ] satisfies Array<[InjectOptions, number]>)(
    'preserves error responses for %j',
    async (request, status) => {
      await expectResponse(portalFixture().app, request, status, true);
    },
  );

  it('keeps unconfigured authentication at 422', async () => {
    await expectResponse(portalFixture(false).app, { url: '/v1/portal/auth/start' }, 422, true);
  });
});

function operatorFixture() {
  const app = appFixture();
  const execute = vi.fn(async (_tool: string, bearer: string | undefined) => {
    if (!bearer) throw new PostboxError('UNAUTHENTICATED', 'operator required');
    if (bearer === 'contributor') throw new PostboxError('FORBIDDEN', 'operator required');
    return { ok: true };
  });
  const service = Object.assign(Object.create(FactoryOperatorService.prototype), {
    execute,
  }) as FactoryOperatorService;
  registerFactoryOperatorRoutes(app, { config: { maxBodyBytes: 1024 } } as Services, service);
  return app;
}

describe('Factory Operator compatibility baseline', () => {
  it('keeps reads/writes at 200 and unknown paths at 404', async () => {
    const app = operatorFixture();
    const headers = { authorization: 'Bearer operator' };
    const read = await expectResponse(app, { url: '/v1/factory/overview', headers }, 200);
    expect(read.headers['x-correlation-id']).toEqual(expect.any(String));
    const write = await expectResponse(
      app,
      {
        method: 'POST',
        url: '/v1/factory/reconcile',
        headers,
        payload: { correlationId: 'baseline-correlation' },
      },
      200,
    );
    expect(write.headers['x-correlation-id']).toBe('baseline-correlation');
    await expectResponse(app, { url: '/v1/factory/overview' }, 401);
    await expectResponse(
      app,
      { url: '/v1/factory/overview', headers: { authorization: 'Bearer contributor' } },
      403,
    );
    await expectResponse(app, { url: '/v1/factory/unknown' }, 404);
    await expectResponse(app, { method: 'DELETE', url: '/v1/factory/overview' }, 404);
  });
});

function credentialFixture() {
  const app = appFixture();
  const key = {
    keyId: 'key',
    provider: 'anthropic',
    label: 'test',
    ownerGithubUserId: '101',
    ownerGithubLogin: 'alice',
    fingerprint: 'fingerprint',
    status: 'active',
    dailyBudgetUsd: null,
    rpmCap: null,
    spentTodayUsd: 0,
    spentDayUtc: '2026-12-24',
    cooldownUntil: null,
    lastErrorCode: null,
    createdAt: '2026-12-24T12:00:00Z',
    updatedAt: '2026-12-24T12:00:00Z',
  };
  registerCredentialPortalRoutes(app, {
    keyVault: {
      list: () => [key],
      add: async () => key,
      revoke: vi.fn(),
      getMetadata: (id: string) => (id === 'missing' ? undefined : key),
    } as unknown as KeyVaultService,
    sessionGuard: {
      async authenticate(request) {
        if (request.headers.cookie !== cookie)
          throw new PostboxError('UNAUTHENTICATED', 'session required');
        if (request.method !== 'GET' && request.headers['x-csrf-token'] !== 'csrf')
          throw new PostboxError('FORBIDDEN', 'csrf required');
        return {
          sessionId: 'session',
          githubUserId: '101',
          githubLogin: 'alice',
          role: 'contributor',
        };
      },
    },
    probeOnAdd: false,
  });
  return app;
}

describe('Credential Portal compatibility baseline', () => {
  it('keeps list at 200, creation at 201 and deletion at 204 with private errors', async () => {
    const app = credentialFixture();
    await expectResponse(app, { url: '/v1/portal/keys', headers: mutationHeaders }, 200);
    await expectResponse(
      app,
      {
        method: 'POST',
        url: '/v1/portal/keys',
        headers: mutationHeaders,
        payload: { provider: 'anthropic', apiKey: 'fixture-key' },
      },
      201,
    );
    const deleted = await expectResponse(
      app,
      { method: 'DELETE', url: '/v1/portal/keys/key', headers: mutationHeaders },
      204,
    );
    expect(deleted.body).toBe('');
    await expectResponse(app, { url: '/v1/portal/keys' }, 401);
    await expectResponse(
      app,
      { method: 'DELETE', url: '/v1/portal/keys/key', headers: { cookie } },
      403,
    );
    await expectResponse(
      app,
      { method: 'DELETE', url: '/v1/portal/keys/missing', headers: mutationHeaders },
      404,
    );
    await expectResponse(
      app,
      { method: 'POST', url: '/v1/portal/keys', headers: mutationHeaders, payload: {} },
      400,
    );
  });
});

function poolFixture() {
  const app = appFixture();
  registerPoolJoinRoutes(app, {
    create: (bearer: string | undefined) => {
      if (!bearer) throw new PostboxError('UNAUTHENTICATED', 'operator required');
      return {
        inviteCode: 'invite-code',
        inviteUrl: `${origin}/join/invite-code`,
        installCommand: 'installer',
        invite: {
          inviteId: 'invite',
          tenantId: 'tenant',
          repoScope: 'owner/repo',
          allowedRoles: ['dev'],
          maxSlotsCeiling: 1,
          maxUses: 1,
          usedCount: 0,
          expiresAt: '2026-12-25T12:00:00Z',
          createdAt: '2026-12-24T12:00:00Z',
          createdByActorId: 'operator',
          revokedAt: null,
        },
      };
    },
    join: async () => {
      throw new PostboxError('FORBIDDEN', 'invite denied');
    },
    planningAuthority: () => ({ scopeId: 'scope', runId: 'run', acceptedDesignReceiptId: null }),
    installer: (params: { inviteCode: string }) => {
      if (params.inviteCode === 'missing') throw new PostboxError('NOT_FOUND', 'invite missing');
      return '#!/bin/sh\nexit 0\n';
    },
    githubClientId: () => 'client-id',
    readArtifact: async (params: { key: string }) => {
      if (params.key === 'missing') throw new PostboxError('NOT_FOUND', 'artifact missing');
      return Buffer.from('artifact');
    },
  } as unknown as PoolInvitesService);
  return app;
}

describe('Pool Join compatibility baseline', () => {
  it('keeps JSON successes/errors and distinct artifact/installer error headers', async () => {
    const app = poolFixture();
    await expectResponse(
      app,
      {
        method: 'POST',
        url: '/v1/shared/invites',
        headers: { authorization: 'Bearer operator' },
        payload: {},
      },
      201,
    );
    await expectResponse(
      app,
      { method: 'POST', url: '/v1/shared/planning-authority', payload: {} },
      200,
    );
    await expectResponse(app, { method: 'POST', url: '/v1/shared/invites', payload: {} }, 401);
    await expectResponse(app, { method: 'POST', url: '/v1/shared/join', payload: {} }, 403);
    const artifact = await expectResponse(
      app,
      { url: '/v1/shared/pool-artifacts/found/file.txt' },
      200,
      true,
    );
    expect(artifact.headers['content-type']).toBe('application/octet-stream');
    await expectResponse(app, { url: '/v1/shared/pool-artifacts/missing/file.txt' }, 404, true);
    const installer = await expectResponse(app, { url: '/join/found' }, 200, true);
    expect(installer.headers['content-type']).toBe('text/x-shellscript; charset=utf-8');
    expect(installer.headers['x-postbox-github-client-id']).toBe('client-id');
    await expectResponse(app, { url: '/join/missing' }, 404);
  });
});

describe.each([
  ['Factory Portal', () => portalFixture().app, '/v1/portal/auth/device', true, 4096],
  ['Factory Operator', operatorFixture, '/v1/factory/reconcile', false, 1024],
  ['Credential Portal', credentialFixture, '/v1/portal/keys', false, 1024],
  ['Pool Join', poolFixture, '/v1/shared/join', false, 1024],
] as const)('%s early error compatibility baseline', (_name, fixture, url, nosniff, limit) => {
  it('preserves malformed JSON, unsupported content types and body-limit statuses', async () => {
    const app = fixture();
    await expectResponse(
      app,
      {
        method: 'POST',
        url,
        headers: { origin, 'content-type': 'application/json' },
        payload: '{',
      },
      400,
      nosniff,
    );
    await expectResponse(
      app,
      {
        method: 'POST',
        url,
        headers: { origin, 'content-type': 'application/xml' },
        payload: '<body/>',
      },
      415,
      nosniff,
    );
    await expectResponse(
      app,
      { method: 'POST', url, headers: { origin }, payload: { padding: 'x'.repeat(limit) } },
      413,
      nosniff,
    );
  });
});
