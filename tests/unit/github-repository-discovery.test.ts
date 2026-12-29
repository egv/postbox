import { generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubClient, GitHubFailure } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
const baseUrl = 'https://github.example.test/api/v3';
const repository = {
  id: '9007199254740993',
  owner: { login: 'Canonical-Owner' },
  name: 'Canonical.Repo',
  full_name: 'Canonical-Owner/Canonical.Repo',
  token: 'upstream-field-must-not-escape',
};
const identity = {
  installationId: '10',
  repositoryId: repository.id,
  owner: repository.owner.login,
  repository: repository.name,
};
const targetPath = '/repos/canonical-owner/canonical.repo';

function fixture(maxPages = 10) {
  const calls: Array<{
    path: string;
    method: string;
    authorization: string | null;
    body: Record<string, unknown>;
  }> = [];
  const state = {
    app: { id: '1', slug: 'fixture-app' },
    installation: {
      id: '10',
      app_id: '1',
      suspended_at: null as string | null,
      permissions: { issues: 'write', metadata: 'read' } as Record<string, string>,
    },
    token: {
      token: 'ghs_discovery_secret',
      expires_at: '2026-07-01T13:00:00.000Z',
      permissions: { metadata: 'read' } as Record<string, string>,
    },
    pages: [[repository]] as unknown[][],
    repository: repository as unknown,
    failure: undefined as
      { path: string; status: number; headers?: Record<string, string> } | undefined,
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname.slice('/api/v3'.length);
    const authorization = request.headers.get('authorization');
    const raw = await request.text();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    calls.push({ path: path + url.search, method: request.method, authorization, body });
    expect(url.origin).toBe('https://github.example.test');
    expect(init?.redirect).toBe('error');
    expect(request.headers.get('x-github-api-version')).toBe('2026-03-10');
    const send = (payload: unknown, status = 200, headers?: Record<string, string>) =>
      new Response(JSON.stringify(payload), { status, headers });
    if (state.failure?.path === path + url.search) {
      return send(
        { message: 'sensitive upstream message' },
        state.failure.status,
        state.failure.headers,
      );
    }
    if (
      path === '/app' ||
      path.startsWith('/app/installations/') ||
      path.endsWith('/installation')
    ) {
      const parts = authorization?.slice(7).split('.') ?? [];
      expect(parts).toHaveLength(3);
      expect(
        verify(
          'RSA-SHA256',
          Buffer.from(`${parts[0]}.${parts[1]}`),
          publicKey,
          Buffer.from(parts[2]!, 'base64url'),
        ),
      ).toBe(true);
      expect(JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()).iss).toBe('1');
      if (path === '/app') return send(state.app);
      if (path === '/app/installations/10' || path === targetPath + '/installation') {
        return send(state.installation);
      }
      if (path === '/app/installations/10/access_tokens' && request.method === 'POST') {
        if (body.repository_ids) {
          return send(
            { ...state.token, token: 'ghs_repository_secret', permissions: body.permissions },
            201,
          );
        }
        return send(state.token, 201);
      }
    }
    expect(authorization).toBe('Bearer ' + state.token.token);
    if (path === '/installation/repositories') {
      const page = Number(url.searchParams.get('page'));
      expect(url.searchParams.get('per_page')).toBe('100');
      return send(
        { repositories: state.pages[page - 1] },
        200,
        page < state.pages.length
          ? { link: '<https://untrusted.example/ignored>; rel="next"' }
          : undefined,
      );
    }
    if (path === targetPath) return send(state.repository);
    throw new Error('Unexpected mocked GitHub request: ' + path);
  });
  const client = new GitHubClient(
    { baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem, maxPages },
    clock,
  );
  return { client, calls, state };
}

afterEach(() => vi.restoreAllMocks());

describe('GitHub installation repository discovery', () => {
  it('lists every bounded page with a separate unrestricted metadata token and canonical identities', async () => {
    const { client, state, calls } = fixture();
    state.pages.push([{ id: 21, owner: { login: 'OtherOwner' }, name: 'OtherRepo' }]);
    const existingScope = { ...identity, repositoryId: '20' };
    await client.token(existingScope);
    await expect(client.listInstallationRepositories('10')).resolves.toEqual([
      identity,
      { installationId: '10', repositoryId: '21', owner: 'OtherOwner', repository: 'OtherRepo' },
    ]);
    await expect(client.token(existingScope)).resolves.toBe('ghs_repository_secret');
    expect(
      calls.filter((call) => call.path.endsWith('/access_tokens')).map((call) => call.body),
    ).toEqual([
      {
        repository_ids: [20],
        permissions: { issues: 'write', metadata: 'read' },
      },
      { permissions: { metadata: 'read' } },
    ]);
    expect(
      calls
        .filter((call) => call.path.startsWith('/installation/repositories'))
        .map((call) => call.path),
    ).toEqual([
      '/installation/repositories?per_page=100&page=1',
      '/installation/repositories?per_page=100&page=2',
    ]);
  });

  it('returns an empty inventory when the installation has no accessible repositories', async () => {
    const { client, state } = fixture();
    state.pages = [[]];
    await expect(client.listInstallationRepositories('10')).resolves.toEqual([]);
  });

  it('fails with UNCERTAIN instead of returning a partial inventory at the page bound', async () => {
    const { client, state, calls } = fixture(1);
    state.pages.push([repository]);
    await expect(client.listInstallationRepositories('10')).rejects.toMatchObject({
      code: 'UNCERTAIN',
      definitive: false,
    });
    expect(calls.filter((call) => call.path.startsWith('/installation/repositories'))).toHaveLength(
      1,
    );
  });

  it('does not return partial results when a later page fails upstream', async () => {
    const { client, state } = fixture();
    state.pages.push([repository]);
    state.failure = { path: '/installation/repositories?per_page=100&page=2', status: 503 };
    await expect(client.listInstallationRepositories('10')).rejects.toMatchObject({
      code: 'EXTERNAL_UNAVAILABLE',
      definitive: false,
    });
  });

  it('rejects a malformed repositories envelope', async () => {
    const { client, state } = fixture();
    state.pages = [];
    await expect(client.listInstallationRepositories('10')).rejects.toMatchObject({
      code: 'EXTERNAL_UNAVAILABLE',
      definitive: false,
    });
  });

  it('rechecks live installation standing even after a successful discovery', async () => {
    const { client, state, calls } = fixture();
    await client.listInstallationRepositories('10');
    state.installation.suspended_at = '2026-07-01T12:00:00.000Z';
    await expect(client.listInstallationRepositories('10')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      definitive: true,
    });
    expect(calls.filter((call) => call.path.endsWith('/access_tokens'))).toHaveLength(1);
  });

  it.each([
    { id: 'other', owner: { login: 'Owner' }, name: 'Repo' },
    { id: '20', owner: null, name: 'Repo' },
    { id: '20', owner: { login: 'Owner' }, name: '../escape' },
    { id: '20', owner: { login: 'Owner' }, name: '' },
  ])('rejects malformed repository identities: %j', async (value) => {
    const { client, state } = fixture();
    state.pages = [[value]];
    await expect(client.listInstallationRepositories('10')).rejects.toBeInstanceOf(GitHubFailure);
  });
});

describe('GitHub canonical owner/repository resolution', () => {
  it('derives installation membership from the configured App and returns canonical names without credentials', async () => {
    const { client, calls } = fixture();
    await expect(
      client.resolveRepository('10', 'canonical-owner', 'canonical.repo'),
    ).resolves.toEqual(identity);
    expect(calls.map((call) => call.path)).toEqual([
      '/app',
      targetPath + '/installation',
      '/app/installations/10/access_tokens',
      targetPath,
    ]);
    expect(calls[2]?.body).toEqual({ permissions: { metadata: 'read' } });
  });

  it('rejects an installation outside the trusted coordinator state before minting credentials', async () => {
    const { client, state, calls } = fixture();
    state.installation.id = '11';
    await expect(
      client.resolveRepository('10', 'canonical-owner', 'canonical.repo'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', definitive: true });
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it.each([targetPath + '/installation', targetPath])(
    'rejects inaccessible repositories at %s',
    async (path) => {
      const { client, state } = fixture();
      state.failure = { path, status: 404 };
      await expect(
        client.resolveRepository('10', 'canonical-owner', 'canonical.repo'),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', definitive: true });
    },
  );

  it.each([
    { ...repository, name: 'Unrelated' },
    { ...repository, owner: { login: 'Unrelated' } },
  ])('rejects a repository response for a different owner or name: %j', async (value) => {
    const { client, state } = fixture();
    state.repository = value;
    await expect(
      client.resolveRepository('10', 'canonical-owner', 'canonical.repo'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', definitive: true });
  });

  it.each([
    ['..', 'repo'],
    ['owner', '../repo'],
    ['', 'repo'],
  ])('rejects invalid repository paths before making requests', async (owner, name) => {
    const { client, calls } = fixture();
    await expect(client.resolveRepository('10', owner, name)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(calls).toEqual([]);
  });
});

describe.each(['list', 'resolve'] as const)(
  'GitHub discovery authority and failures (%s)',
  (operation) => {
    const run = (client: GitHubClient) =>
      operation === 'list'
        ? client.listInstallationRepositories('10')
        : client.resolveRepository('10', 'canonical-owner', 'canonical.repo');

    it.each([
      'appId',
      'appSlug',
      'installationId',
      'installationApp',
      'suspended',
      'issues',
      'metadata',
    ])('rejects invalid %s authority before minting', async (invalid) => {
      const { client, state, calls } = fixture();
      if (invalid === 'appId') state.app.id = '2';
      if (invalid === 'appSlug') state.app.slug = 'different-app';
      if (invalid === 'installationId') state.installation.id = '11';
      if (invalid === 'installationApp') state.installation.app_id = '2';
      if (invalid === 'suspended') state.installation.suspended_at = '2026-07-01T12:00:00.000Z';
      if (invalid === 'issues') state.installation.permissions.issues = 'read';
      if (invalid === 'metadata') delete state.installation.permissions.metadata;
      await expect(run(client)).rejects.toMatchObject({ code: 'FORBIDDEN', definitive: true });
      expect(calls.some((call) => call.method === 'POST')).toBe(false);
    });

    it.each(['token', 'expiry', 'malformedExpiry', 'permissions'])(
      'rejects invalid minted %s',
      async (invalid) => {
        const { client, state } = fixture();
        if (invalid === 'token') state.token.token = '';
        if (invalid === 'expiry') state.token.expires_at = '2026-07-01T11:00:00.000Z';
        if (invalid === 'malformedExpiry') state.token.expires_at = 'invalid';
        if (invalid === 'permissions') state.token.permissions = {};
        await expect(run(client)).rejects.toMatchObject({ code: 'FORBIDDEN', definitive: true });
      },
    );

    it.each(['app', 'installation', 'token'])(
      'propagates upstream failure during %s authentication',
      async (stage) => {
        const { client, state, calls } = fixture();
        state.failure = {
          path:
            stage === 'app'
              ? '/app'
              : stage === 'token'
                ? '/app/installations/10/access_tokens'
                : operation === 'list'
                  ? '/app/installations/10'
                  : targetPath + '/installation',
          status: 503,
        };
        await expect(run(client)).rejects.toMatchObject({
          code: 'EXTERNAL_UNAVAILABLE',
          definitive: false,
        });
        expect(calls.at(-1)?.path).toBe(state.failure.path);
      },
    );

    it('sanitizes transport failures without exposing credentials or upstream messages', async () => {
      const { client } = fixture();
      vi.mocked(fetch).mockRejectedValueOnce(new Error('sensitive upstream message'));
      await expect(run(client)).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
        definitive: false,
        message: 'GitHub operation unavailable or not authorized',
      });
    });

    it.each([401, 403, 429, 500, 503])(
      'preserves sanitized upstream failure mapping for HTTP %s',
      async (status) => {
        const { client, state } = fixture();
        state.failure = {
          path:
            operation === 'list' ? '/installation/repositories?per_page=100&page=1' : targetPath,
          status,
          headers: { 'retry-after': '120' },
        };
        await expect(run(client)).rejects.toMatchObject({
          code:
            status === 429 ? 'RATE_LIMITED' : status < 500 ? 'FORBIDDEN' : 'EXTERNAL_UNAVAILABLE',
          definitive: status < 500,
          message: 'GitHub operation unavailable or not authorized',
          ...(status === 429 ? { retryAt: '2026-07-01T12:02:00.000Z' } : {}),
        });
      },
    );
  },
);
