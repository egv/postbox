import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GitHubFailure,
  GitHubPullRequestCreateConflict,
  PipelineGitHubClient,
} from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const scope = { installationId: '10', repositoryId: '20', owner: 'owner', repository: 'repo' };
const input = {
  title: 'Deliver run',
  body: 'Verified delivery',
  headBranch: 'postbox/run-one',
  headSha: 'a'.repeat(40),
  baseBranch: 'main',
};
const remotePr = {
  number: 54,
  html_url: 'https://github.com/owner/repo/pull/54',
  head: { ref: input.headBranch, sha: input.headSha, repo: { id: 20 } },
  base: { ref: input.baseBranch, repo: { id: 20 } },
};
const duplicate = {
  message: 'Validation Failed',
  errors: [
    {
      resource: 'PullRequest',
      code: 'custom',
      message: 'A pull request already exists for owner:postbox/run-one.',
    },
  ],
};

function json(value: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

interface Call {
  path: string;
  method: string;
  headers: Headers;
}

function fixture(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const permissions = {
    issues: 'write',
    pull_requests: 'write',
    contents: 'read',
    metadata: 'read',
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL, init: RequestInit) => {
      const call = {
        path: url.pathname,
        method: init.method ?? 'GET',
        headers: new Headers(init.headers),
      };
      if (call.path === '/app') return json({ id: 1, slug: 'fixture-app' });
      if (call.path === '/app/installations/10')
        return json({ id: 10, app_id: 1, suspended_at: null, permissions });
      if (call.path === '/app/installations/10/access_tokens')
        return json({
          token: 'fixture-token',
          expires_at: '2026-07-01T13:00:00.000Z',
          permissions,
        });
      calls.push(call);
      return respond(call);
    }),
  );
  const client = new PipelineGitHubClient(
    { baseUrl: 'https://github.example.test', appId: '1', appSlug: 'fixture-app', privateKey },
    new FakeClock(new Date('2026-07-01T12:00:00.000Z')),
  );
  return { client, calls };
}

afterEach(() => vi.unstubAllGlobals());

describe('PR create conflicts and fresh readback', () => {
  it.each([409, 422] as const)('exposes a scoped create conflict for HTTP %s', async (status) => {
    const { client, calls } = fixture(() => json(duplicate, status));
    const authorize = vi.fn();
    const failure = await client.upsertPullRequest(scope, input, authorize).catch((error) => error);
    expect(failure).toBeInstanceOf(GitHubPullRequestCreateConflict);
    expect(failure).toMatchObject({
      status,
      definitive: true,
      code: status === 422 ? 'UNSUPPORTED_CAPABILITY' : 'EXTERNAL_UNAVAILABLE',
    });
    expect(authorize).toHaveBeenCalledOnce();
    expect(calls.map(({ method }) => method)).toEqual(['POST']);
  });

  it.each([
    { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'invalid' }] },
    { message: 'Validation Failed', errors: [{ resource: 'Issue', code: 'already_exists' }] },
    {
      ...duplicate,
      errors: [...duplicate.errors, { resource: 'PullRequest', code: 'invalid', field: 'base' }],
    },
    { message: 'Validation Failed', errors: [] },
  ])('keeps unrelated or mixed validation errors outside conflict recovery: %j', async (body) => {
    const { client } = fixture(() => json(body, 422));
    const failure = await client.upsertPullRequest(scope, input).catch((error) => error);
    expect(failure).toBeInstanceOf(GitHubFailure);
    expect(failure).not.toBeInstanceOf(GitHubPullRequestCreateConflict);
    expect(failure).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', definitive: true });
  });

  it('does not classify a PATCH validation failure as a create conflict', async () => {
    const { client } = fixture(() => json(duplicate, 422));
    const failure = await client
      .upsertPullRequest(scope, { ...input, number: 54 })
      .catch((error) => error);
    expect(failure).toBeInstanceOf(GitHubFailure);
    expect(failure).not.toBeInstanceOf(GitHubPullRequestCreateConflict);
  });

  it.each(['invalid JSON', JSON.stringify({ ...duplicate, padding: 'x'.repeat(16 * 1024) })])(
    'preserves HTTP 422 failure when conflict details are unreadable',
    async (body) => {
      const { client } = fixture(() => new Response(body, { status: 422 }));
      const failure = await client.upsertPullRequest(scope, input).catch((error) => error);
      expect(failure).not.toBeInstanceOf(GitHubPullRequestCreateConflict);
      expect(failure).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', definitive: true });
    },
  );

  it('invalidates an empty cached PR list after a create conflict and reads the committed PR', async () => {
    let created = false;
    const { client, calls } = fixture(({ method }) => {
      if (method === 'POST') {
        created = true;
        return json(duplicate, 422);
      }
      return json(created ? [remotePr] : [], 200, { etag: created ? '"created"' : '"empty"' });
    });
    await expect(
      client.listPullRequests(scope, input.headBranch, input.baseBranch),
    ).resolves.toEqual([]);
    await expect(client.upsertPullRequest(scope, input)).rejects.toBeInstanceOf(
      GitHubPullRequestCreateConflict,
    );
    await expect(
      client.listPullRequests(scope, input.headBranch, input.baseBranch, { fresh: true }),
    ).resolves.toEqual([
      {
        number: 54,
        url: remotePr.html_url,
        headBranch: input.headBranch,
        headSha: input.headSha,
        baseBranch: input.baseBranch,
      },
    ]);
    expect(calls.at(-1)?.headers.has('if-none-match')).toBe(false);
  });

  it('bypasses an empty ETag on explicit fresh readback and caches the new response', async () => {
    let fresh = false;
    const { client, calls } = fixture(({ headers }) => {
      if (headers.has('if-none-match'))
        return new Response(null, { status: 304, headers: { etag: '"same"' } });
      return json(fresh ? [remotePr] : [], 200, { etag: '"same"' });
    });
    await expect(
      client.listPullRequests(scope, input.headBranch, input.baseBranch),
    ).resolves.toEqual([]);
    fresh = true;
    await expect(
      client.listPullRequests(scope, input.headBranch, input.baseBranch, { fresh: true }),
    ).resolves.toMatchObject([{ number: 54, headSha: input.headSha }]);
    await expect(
      client.listPullRequests(scope, input.headBranch, input.baseBranch),
    ).resolves.toMatchObject([{ number: 54, headSha: input.headSha }]);
    expect(calls.map(({ headers }) => headers.get('if-none-match'))).toEqual([
      null,
      null,
      '"same"',
    ]);
  });

  it('prevents an older empty response from replacing fresh readback in the cache', async () => {
    let resolveOlder: (response: Response) => void = () => {};
    let olderStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      olderStarted = resolve;
    });
    let count = 0;
    const { client, calls } = fixture(({ headers }) => {
      if (++count === 1) {
        olderStarted();
        return new Promise<Response>((resolve) => {
          resolveOlder = resolve;
        });
      }
      if (headers.get('if-none-match') === '"created"') return new Response(null, { status: 304 });
      return json([remotePr], 200, { etag: '"created"' });
    });
    const older = client.listPullRequests(scope, input.headBranch, input.baseBranch);
    await started;
    await expect(
      client.listPullRequests(scope, input.headBranch, input.baseBranch, { fresh: true }),
    ).resolves.toMatchObject([{ number: 54 }]);
    resolveOlder(json([], 200, { etag: '"empty"' }));
    await expect(older).resolves.toEqual([]);
    await expect(
      client.listPullRequests(scope, input.headBranch, input.baseBranch),
    ).resolves.toMatchObject([{ number: 54 }]);
    expect(calls.at(-1)?.headers.get('if-none-match')).toBe('"created"');
  });
});
