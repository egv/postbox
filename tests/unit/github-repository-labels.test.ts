import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubClient } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const scope = { installationId: '10', repositoryId: '20', owner: 'owner', repository: 'repo' };
const repositoryPath = '/repos/owner/repo';
const labelsPath = repositoryPath + '/labels';
const requested = { name: 'ready / review', color: '123abc', description: 'Ready for review' };
const created = { id: '30', ...requested };
const unrelated = { id: '31', name: 'bug', color: 'ff0000', description: null };
const duplicate = { errors: [{ resource: 'Label', code: 'already_exists', field: 'name' }] };

function json(value: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(value), { status, headers });
}

interface Call {
  path: string;
  method: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

function fixture(maxPages = 10) {
  const calls: Call[] = [];
  const state = {
    repository: { id: '20', name: 'repo', owner: { login: 'owner' } },
    permissions: { issues: 'write', metadata: 'read' },
    pages: [[unrelated]] as unknown[],
    respond: (_call: Call): Response | undefined => undefined,
    create: (): Response => {
      state.pages = [[unrelated, created]];
      return json(created, 201);
    },
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const raw = await request.text();
    const call = {
      path: url.pathname + url.search,
      method: request.method,
      authorization: request.headers.get('authorization'),
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
    calls.push(call);
    const override = state.respond(call);
    if (override) return override;
    if (call.path === '/app') return json({ id: 1, slug: 'fixture-app' });
    if (call.path === '/app/installations/10')
      return json({ id: 10, app_id: 1, suspended_at: null, permissions: state.permissions });
    if (call.path === '/app/installations/10/access_tokens')
      return json({
        token: 'ghs_repository_token',
        expires_at: '2026-07-01T13:00:00.000Z',
        permissions: state.permissions,
      });
    if (call.path === '/installation/repositories?per_page=100&page=1')
      return json({ repositories: [{ id: '20' }] });
    if (call.path === repositoryPath) return json(state.repository);
    if (url.pathname === labelsPath) {
      if (request.method === 'POST') return state.create();
      if (request.method === 'GET') {
        const page = Number(url.searchParams.get('page'));
        return json(
          state.pages[page - 1],
          200,
          page < state.pages.length
            ? { link: '<https://untrusted.example/ignored>; rel="next"' }
            : undefined,
        );
      }
    }
    throw new Error('Unexpected mocked GitHub request: ' + call.path);
  });
  const client = new GitHubClient(
    {
      baseUrl: 'https://github.example.test',
      appId: '1',
      appSlug: 'fixture-app',
      privateKey,
      maxPages,
    },
    new FakeClock(new Date('2026-07-01T12:00:00.000Z')),
  );
  const labelCalls = () => calls.filter(({ path }) => path.startsWith(labelsPath));
  return { client, calls, state, labelCalls };
}

afterEach(() => vi.restoreAllMocks());

describe('GitHub repository labels', () => {
  it('inspects all label pages without mutations or exposing extra upstream fields', async () => {
    const { client, state, labelCalls } = fixture();
    state.pages = [[{ ...unrelated, extra: 'private' }], [created]];

    await expect(client.listRepositoryLabels(scope)).resolves.toEqual([unrelated, created]);

    expect(labelCalls().map(({ path, method }) => ({ path, method }))).toEqual([
      { path: labelsPath + '?per_page=100&page=1', method: 'GET' },
      { path: labelsPath + '?per_page=100&page=2', method: 'GET' },
    ]);
  });

  it('returns an empty label inventory without creating defaults', async () => {
    const { client, state, labelCalls } = fixture();
    state.pages = [[]];
    await expect(client.listRepositoryLabels(scope)).resolves.toEqual([]);
    expect(labelCalls().map(({ method }) => method)).toEqual(['GET']);
  });

  it('preserves a present label and its metadata, including different name casing', async () => {
    const { client, state, labelCalls } = fixture();
    const existing = { ...created, name: 'Ready / Review', color: 'ffffff', description: 'Custom' };
    state.pages = [[unrelated], [existing]];

    await expect(client.ensureRepositoryLabel(scope, requested)).resolves.toEqual(existing);

    expect(labelCalls().map(({ method }) => method)).toEqual(['GET', 'GET']);
    expect(state.pages).toEqual([[unrelated], [existing]]);
  });

  it('creates only the explicitly requested missing label and is idempotent', async () => {
    const { client, calls, state, labelCalls } = fixture();
    const authorize = vi.fn();

    await expect(client.ensureRepositoryLabel(scope, requested, authorize)).resolves.toEqual(
      created,
    );
    await expect(client.ensureRepositoryLabel(scope, requested, authorize)).resolves.toEqual(
      created,
    );

    expect(labelCalls().map(({ method }) => method)).toEqual(['GET', 'POST', 'GET']);
    expect(labelCalls().find(({ method }) => method === 'POST')?.body).toEqual(requested);
    expect(state.pages).toEqual([[unrelated, created]]);
    expect(authorize).toHaveBeenCalledOnce();
    expect(
      calls.filter(({ path }) => path.endsWith('/access_tokens')).map(({ body }) => body),
    ).toEqual([
      { repository_ids: [20], permissions: { issues: 'write', metadata: 'read' } },
      { repository_ids: [20], permissions: { issues: 'write', metadata: 'read' } },
    ]);
    expect(
      labelCalls().every(({ authorization }) => authorization === 'Bearer ghs_repository_token'),
    ).toBe(true);
    expect(calls.findIndex(({ path }) => path === repositoryPath)).toBeLessThan(
      calls.findIndex(({ path }) => path.startsWith(labelsPath)),
    );
  });

  it.each([409, 422])('verifies a concurrently created label after HTTP %s', async (status) => {
    const { client, state, labelCalls } = fixture();
    const concurrent = { ...created, color: 'ffffff', description: 'Created elsewhere' };
    state.create = () => {
      state.pages = [[unrelated], [concurrent]];
      return json(duplicate, status);
    };

    await expect(client.ensureRepositoryLabel(scope, requested)).resolves.toEqual(concurrent);

    expect(labelCalls().map(({ method }) => method)).toEqual(['GET', 'POST', 'GET', 'GET']);
    expect(state.pages).toEqual([[unrelated], [concurrent]]);
  });

  it('propagates denied creation without hiding it behind a concurrent label', async () => {
    const { client, state, labelCalls } = fixture();
    state.create = () => {
      state.pages = [[unrelated, created]];
      return json({ message: 'denied' }, 403);
    };

    await expect(client.ensureRepositoryLabel(scope, requested)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      definitive: true,
    });
    expect(labelCalls().map(({ method }) => method)).toEqual(['GET', 'POST']);
  });

  it('accepts a name-only request without supplying unrequested defaults', async () => {
    const { client, labelCalls } = fixture();
    await expect(client.ensureRepositoryLabel(scope, { name: requested.name })).resolves.toEqual(
      created,
    );
    expect(labelCalls().find(({ method }) => method === 'POST')?.body).toEqual({
      name: requested.name,
    });
  });

  it('keeps the verified repository and requested label stable across asynchronous work', async () => {
    const { client, state, labelCalls } = fixture();
    const mutableScope = { ...scope };
    const input = { ...requested };
    state.respond = ({ path, method }) => {
      if (path.startsWith(labelsPath) && method === 'GET') {
        mutableScope.repository = 'other-repo';
        input.name = 'other-label';
      }
      return undefined;
    };

    await expect(client.ensureRepositoryLabel(mutableScope, input)).resolves.toEqual(created);
    expect(labelCalls().find(({ method }) => method === 'POST')?.body).toEqual(requested);
  });

  it('does not create when the write authorization callback fails', async () => {
    const { client, labelCalls } = fixture();
    const denied = new Error('authorization expired');
    await expect(
      client.ensureRepositoryLabel(scope, requested, () => {
        throw denied;
      }),
    ).rejects.toBe(denied);
    expect(labelCalls().map(({ method }) => method)).toEqual(['GET']);
  });

  it.each([409, 422])(
    'retains HTTP %s when concurrent readback does not find the requested label',
    async (status) => {
      const { client, state, labelCalls } = fixture();
      state.create = () => json(duplicate, status);
      await expect(client.ensureRepositoryLabel(scope, requested)).rejects.toMatchObject({
        code: status === 422 ? 'UNSUPPORTED_CAPABILITY' : 'EXTERNAL_UNAVAILABLE',
        definitive: true,
      });
      expect(labelCalls().map(({ method }) => method)).toEqual(['GET', 'POST', 'GET']);
    },
  );

  it.each([
    { errors: [{ resource: 'Label', code: 'invalid' }] },
    { errors: [{ resource: 'Issue', code: 'already_exists' }] },
    { errors: [...duplicate.errors, { resource: 'Label', code: 'invalid' }] },
    { errors: [] },
  ])('propagates unrelated or mixed validation failures: %j', async (body) => {
    const { client, state, labelCalls } = fixture();
    state.create = () => {
      state.pages = [[unrelated, created]];
      return json(body, 422);
    };
    await expect(client.ensureRepositoryLabel(scope, requested)).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      definitive: true,
    });
    expect(labelCalls().map(({ method }) => method)).toEqual(['GET', 'POST']);
  });

  it.each(['invalid JSON', JSON.stringify({ ...duplicate, padding: 'x'.repeat(16 * 1024) })])(
    'preserves an unreadable or oversized create validation failure',
    async (body) => {
      const { client, state, labelCalls } = fixture();
      state.create = () => new Response(body, { status: 422 });
      await expect(client.ensureRepositoryLabel(scope, requested)).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        definitive: true,
      });
      expect(labelCalls().map(({ method }) => method)).toEqual(['GET', 'POST']);
    },
  );

  it.each(['inspect', 'create', 'readback'] as const)(
    'propagates %s failures accurately',
    async (phase) => {
      for (const [status, code, definitive] of [
        [403, 'FORBIDDEN', true],
        [404, 'NOT_FOUND', true],
        [429, 'RATE_LIMITED', true],
        [503, 'EXTERNAL_UNAVAILABLE', false],
      ] as const) {
        const { client, state, labelCalls } = fixture();
        let attempted = false;
        state.respond = ({ path, method }) => {
          if (!path.startsWith(labelsPath)) return undefined;
          if (
            phase === 'inspect' ||
            (phase === 'readback' && attempted) ||
            (phase === 'create' && method === 'POST')
          )
            return json({}, status, { 'retry-after': '120' });
          return undefined;
        };
        state.create = () => {
          attempted = true;
          return json(duplicate, 422);
        };
        await expect(client.ensureRepositoryLabel(scope, requested)).rejects.toMatchObject({
          code,
          definitive,
          ...(status === 429 ? { retryAt: '2026-07-01T12:02:00.000Z' } : {}),
        });
        expect(labelCalls().map(({ method }) => method)).toEqual(
          phase === 'inspect'
            ? ['GET']
            : phase === 'create'
              ? ['GET', 'POST']
              : ['GET', 'POST', 'GET'],
        );
        vi.restoreAllMocks();
      }
    },
  );

  it.each(['list', 'ensure'] as const)(
    'checks repository identity before %s',
    async (operation) => {
      const { client, state, labelCalls } = fixture();
      state.repository.id = '21';
      await expect(
        operation === 'list'
          ? client.listRepositoryLabels(scope)
          : client.ensureRepositoryLabel(scope, requested),
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        definitive: true,
      });
      expect(labelCalls()).toEqual([]);
    },
  );

  it.each(['/app/installations/10', '/app/installations/10/access_tokens', repositoryPath])(
    'does not treat a 404 at %s as a missing label',
    async (path) => {
      const { client, state, labelCalls } = fixture();
      state.respond = (call) => (call.path === path ? json({}, 404) : undefined);
      await expect(client.ensureRepositoryLabel(scope, requested)).rejects.toMatchObject({
        code: 'NOT_FOUND',
        definitive: true,
      });
      expect(labelCalls()).toEqual([]);
    },
  );

  it('rejects insufficient installation permissions before inspecting or writing labels', async () => {
    const { client, state, calls, labelCalls } = fixture();
    state.permissions.issues = 'read';
    await expect(client.ensureRepositoryLabel(scope, requested)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      definitive: true,
    });
    expect(calls.some(({ method }) => method === 'POST')).toBe(false);
    expect(labelCalls()).toEqual([]);
  });

  it('does not use a partial label inventory as an absence proof', async () => {
    const { client, state, labelCalls } = fixture(1);
    state.pages = [[unrelated], [created]];
    await expect(client.ensureRepositoryLabel(scope, requested)).rejects.toMatchObject({
      code: 'UNCERTAIN',
      definitive: false,
    });
    expect(labelCalls().map(({ method }) => method)).toEqual(['GET']);
  });

  it.each([
    { value: {} },
    { value: [null] },
    { value: [{ ...created, name: '' }] },
    { value: [{ ...created, color: 'invalid' }] },
    { value: [{ ...created, id: 'invalid' }] },
    { value: [{ ...created, description: 123 }] },
  ])('rejects malformed label inventories before writing: %j', async ({ value }) => {
    const { client, state, labelCalls } = fixture();
    state.pages = [value];
    await expect(client.ensureRepositoryLabel(scope, requested)).rejects.toMatchObject({
      code: 'EXTERNAL_UNAVAILABLE',
      definitive: false,
    });
    expect(labelCalls().map(({ method }) => method)).toEqual(['GET']);
  });

  it('rejects a create response for a different label', async () => {
    const { client, state } = fixture();
    state.create = () => json(unrelated, 201);
    await expect(client.ensureRepositoryLabel(scope, requested)).rejects.toMatchObject({
      code: 'EXTERNAL_UNAVAILABLE',
      definitive: false,
    });
  });

  it.each([
    { name: '' },
    { name: '  ' },
    { name: 'bad\nname' },
    { ...requested, color: '#123abc' },
  ])('rejects invalid label requests without contacting GitHub: %j', async (input) => {
    const { client, calls } = fixture();
    await expect(client.ensureRepositoryLabel(scope, input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(calls).toEqual([]);
  });
});
