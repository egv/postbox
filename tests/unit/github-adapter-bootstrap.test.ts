import { generateKeyPairSync, verify } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubClient, GitHubFailure, PipelineGitHubClient } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import type { SharedRepositoryIdentity } from '../../src/domain/shared';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const defaultScope: SharedRepositoryIdentity = {
  installationId: '10',
  repositoryId: '20',
  owner: 'owner',
  repository: 'repo',
};

interface RecordedRequest {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string | undefined>;
  body: Record<string, unknown>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

interface MockGitHubOptions {
  clock: FakeClock;
  tokenExpiresInMs?: number;
  installationPermissions?: Record<string, string>;
  suspendedAt?: string | null;
  mintDelayMs?: number;
}

async function startMockGitHub(options: MockGitHubOptions) {
  const calls: RecordedRequest[] = [];
  let tokenCounter = 0;
  const revokedTokens = new Set<string>();
  const validIssuesTokens = new Set<string>();
  const validPipelineTokens = new Set<string>();
  let currentEtag = '"etag-v1"';
  let botLookupCount = 0;
  const baseUrl = 'https://github.example.test';

  const state = {
    tokenExpiresInMs: options.tokenExpiresInMs ?? 60 * 60_000,
    installationPermissions: options.installationPermissions ?? {
      issues: 'write',
      metadata: 'read',
      contents: 'write',
      pull_requests: 'write',
      statuses: 'read',
    },
    suspendedAt: options.suspendedAt ?? (null as string | null),
    mintDelayMs: options.mintDelayMs ?? 0,
    issues: [
      {
        id: 30,
        number: 1,
        title: 'Eligible parent issue',
        body: 'Ship feature',
        state: 'open',
        labels: [{ name: 'postbox' }],
        user: { id: 707001, login: 'fixture-app[bot]', type: 'Bot' },
        performed_via_github_app: null,
      },
    ] as Array<Record<string, unknown>>,
    pr: {
      number: 42,
      state: 'open',
      created_at: undefined as unknown,
      merged: false,
      merge_commit_sha: null as string | null,
      mergeable: true as boolean | null,
      mergeable_state: 'clean' as string | undefined,
      html_url: 'https://github.com/owner/repo/pull/42',
      head: {
        ref: 'postbox/run-1',
        sha: 'a'.repeat(40),
        repo: { id: 20 },
      },
      base: {
        ref: 'main',
        repo: { id: 20 },
      },
    },
    commitStatus: {
      httpStatus: 200,
      payload: {
        state: 'success',
        total_count: 2,
        statuses: [{ context: 'ci/test', state: 'success' }],
      } as Record<string, unknown>,
    },
    checkRuns: {
      httpStatus: 200,
      payload: { check_runs: [] } as Record<string, unknown>,
    },
    mergeResponse: {
      httpStatus: 200,
      payload: {
        merged: true,
        sha: 'c'.repeat(40),
        message: 'Pull Request successfully merged',
      } as Record<string, unknown>,
    },
  };

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const raw = await request.text();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const headers = Object.fromEntries(request.headers);
    calls.push({
      method,
      path,
      search: url.search,
      headers,
      body,
    });

    const send = (status: number, payload?: unknown, extraHeaders?: Record<string, string>) => {
      return new Response(payload !== undefined ? JSON.stringify(payload) : null, {
        status,
        headers: {
          ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
          ...extraHeaders,
        },
      });
    };

    if (path === '/app' || path.startsWith('/app/installations/')) {
      const parts = headers.authorization?.slice(7).split('.') ?? [];
      const verified =
        parts.length === 3 &&
        verify(
          'RSA-SHA256',
          Buffer.from(`${parts[0]}.${parts[1]}`),
          publicKey,
          Buffer.from(parts[2]!, 'base64url'),
        );
      if (!verified) return send(401, {});
      if (path === '/app') return send(200, { id: 1, slug: 'fixture-app' });
      const instMatch = path.match(/^\/app\/installations\/(\d+)$/);
      if (instMatch && method === 'GET') {
        return send(200, {
          id: Number(instMatch[1]),
          app_id: 1,
          suspended_at: state.suspendedAt,
          permissions: state.installationPermissions,
        });
      }
      const tokenMatch = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
      if (tokenMatch && method === 'POST') {
        if (state.mintDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, state.mintDelayMs));
        }
        const requested = (body.permissions ?? {}) as Record<string, string>;
        const isPipeline = requested.pull_requests === 'write';
        const minted = `${isPipeline ? 'ghs_pipeline' : 'ghs_issues'}_${++tokenCounter}`;
        if (isPipeline) validPipelineTokens.add(minted);
        else validIssuesTokens.add(minted);
        const expiresAt = new Date(
          options.clock.now().getTime() + state.tokenExpiresInMs,
        ).toISOString();
        return send(201, {
          token: minted,
          expires_at: expiresAt,
          permissions: requested,
        });
      }
      return send(404, {});
    }

    const bearer = headers.authorization?.startsWith('Bearer ')
      ? headers.authorization.slice('Bearer '.length)
      : '';
    if (
      !bearer ||
      revokedTokens.has(bearer) ||
      (!validIssuesTokens.has(bearer) && !validPipelineTokens.has(bearer))
    ) {
      return send(401, { message: 'Bad credentials' });
    }

    if (path === '/installation/repositories' && method === 'GET') {
      return send(200, {
        repositories: [
          {
            id: 20,
            name: 'repo',
            owner: { login: 'owner' },
            full_name: 'owner/repo',
          },
        ],
      });
    }
    if (path === '/repos/owner/repo' && method === 'GET') {
      return send(200, {
        id: 20,
        name: 'repo',
        owner: { login: 'owner' },
        full_name: 'owner/repo',
      });
    }

    if (path === '/users/fixture-app%5Bbot%5D' && method === 'GET') {
      botLookupCount++;
      return send(200, { id: 707001, login: 'fixture-app[bot]', type: 'Bot' });
    }

    const repoIssueMatch = path.match(/^\/repos\/([^/]+)\/([^/]+)\/issues$/);
    if (repoIssueMatch && method === 'GET') {
      const owner = decodeURIComponent(repoIssueMatch[1]!);
      const repository = decodeURIComponent(repoIssueMatch[2]!);
      const ifNoneMatch = headers['if-none-match'];
      if (currentEtag && ifNoneMatch === currentEtag) {
        return send(304, undefined, { etag: currentEtag });
      }
      const hydrated = state.issues.map((item) => ({
        ...item,
        repository_url: `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`,
      }));
      return send(200, hydrated, currentEtag ? { etag: currentEtag } : undefined);
    }

    const singleIssueMatch = path.match(/^\/repos\/owner\/repo\/issues\/(\d+)$/);
    if (singleIssueMatch && method === 'GET') {
      const found = state.issues.find((item) => item.number === Number(singleIssueMatch[1]));
      if (!found) return send(404, {});
      return send(200, {
        ...found,
        repository_url: `${baseUrl}/repos/owner/repo`,
      });
    }

    const prMatch = path.match(/^\/repos\/owner\/repo\/pulls\/(\d+)$/);
    if (prMatch && method === 'GET') {
      if (!validPipelineTokens.has(bearer)) return send(403, {});
      if (Number(prMatch[1]) !== state.pr.number) return send(404, {});
      return send(200, state.pr);
    }

    const statusMatch = path.match(/^\/repos\/owner\/repo\/commits\/([a-f0-9]{40})\/status$/);
    if (statusMatch && method === 'GET') {
      if (!validPipelineTokens.has(bearer)) return send(403, {});
      return send(state.commitStatus.httpStatus, state.commitStatus.payload);
    }

    const checkRunsMatch = path.match(
      /^\/repos\/owner\/repo\/commits\/([a-f0-9]{40})\/check-runs$/,
    );
    if (checkRunsMatch && method === 'GET') {
      if (!validPipelineTokens.has(bearer)) return send(403, {});
      return send(state.checkRuns.httpStatus, state.checkRuns.payload);
    }

    const mergeMatch = path.match(/^\/repos\/owner\/repo\/pulls\/(\d+)\/merge$/);
    if (mergeMatch && method === 'PUT') {
      if (!validPipelineTokens.has(bearer)) return send(403, {});
      return send(state.mergeResponse.httpStatus, state.mergeResponse.payload);
    }

    return send(404, {});
  });

  return {
    baseUrl,
    calls,
    state,
    revokeToken: (token: string) => revokedTokens.add(token),
    revokeAllTokens: () => {
      for (const token of validIssuesTokens) revokedTokens.add(token);
      for (const token of validPipelineTokens) revokedTokens.add(token);
    },
    setEtag: (etag: string) => {
      currentEtag = etag;
    },
    getBotLookupCount: () => botLookupCount,
    mintCount: () => calls.filter((c) => c.path.endsWith('/access_tokens')).length,
    appAuthCallCount: () =>
      calls.filter((c) => c.path === '/app' || c.path.startsWith('/app/installations/')).length,
  };
}

describe('GitHubClient scoped installation token cache', () => {
  it('reuses 1 minted installation token across 10 sequential getIssue calls and refreshes on TTL expiry', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({ clock, tokenExpiresInMs: 60 * 60_000 });
    const client = new GitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    for (let i = 0; i < 10; i++) {
      const issue = await client.getIssue(defaultScope, 1);
      expect(issue).toMatchObject({ id: '30', number: 1, appCreator: true });
    }
    expect(mock.mintCount()).toBe(1);
    expect(mock.appAuthCallCount()).toBe(3); // /app + /app/installations/10 + /access_tokens once

    // Still within 55-minute default TTL -> 0 new mints.
    clock.advanceMs(54 * 60_000);
    await client.getIssue(defaultScope, 1);
    expect(mock.mintCount()).toBe(1);

    // Past 55-minute default TTL -> refreshes token cleanly.
    clock.advanceMs(60_000);
    await client.getIssue(defaultScope, 1);
    expect(mock.mintCount()).toBe(2);
  });

  it('clamps cached TTL against remote token expires_at - 5 minutes and custom tokenCacheTtlMs', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    // Token expires in 12 minutes -> clamped cache window is 12 - 5 = 7 minutes, even though default TTL is 55m.
    const mock = await startMockGitHub({ clock, tokenExpiresInMs: 12 * 60_000 });
    const client = new GitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    await client.getIssue(defaultScope, 1);
    expect(mock.mintCount()).toBe(1);

    clock.advanceMs(6 * 60_000 + 59_000);
    await client.getIssue(defaultScope, 1);
    expect(mock.mintCount()).toBe(1);

    clock.advanceMs(1_000);
    await client.getIssue(defaultScope, 1);
    expect(mock.mintCount()).toBe(2);

    // Custom shorter tokenCacheTtlMs overrides longer remote expires_at.
    mock.state.tokenExpiresInMs = 60 * 60_000;
    const shortTtlClient = new GitHubClient(
      {
        baseUrl: mock.baseUrl,
        appId: '1',
        appSlug: 'fixture-app',
        privateKey: pem,
        tokenCacheTtlMs: 10_000,
      },
      clock,
    );
    await shortTtlClient.getIssue(defaultScope, 1);
    expect(mock.mintCount()).toBe(3);
    clock.advanceMs(9_999);
    await shortTtlClient.getIssue(defaultScope, 1);
    expect(mock.mintCount()).toBe(3);
    clock.advanceMs(1);
    await shortTtlClient.getIssue(defaultScope, 1);
    expect(mock.mintCount()).toBe(4);
  });

  it('evicts cached token and retries once transparently when GitHub returns HTTP 401', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({ clock });
    const client = new PipelineGitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    // Warm both issues and pipeline caches.
    await client.getIssue(defaultScope, 1);
    await client.getPullRequestStatus(defaultScope, 42);
    expect(mock.mintCount()).toBe(2);

    // Revoke both tokens mid-TTL without advancing the clock.
    mock.revokeAllTokens();

    const issue = await client.getIssue(defaultScope, 1);
    expect(issue.id).toBe('30');
    expect(mock.mintCount()).toBe(3);

    const prStatus = await client.getPullRequestStatus(defaultScope, 42);
    expect(prStatus.number).toBe(42);
    expect(mock.mintCount()).toBe(4);

    // Subsequent calls reuse the newly refreshed tokens without re-minting.
    await client.getIssue(defaultScope, 1);
    await client.getPullRequestStatus(defaultScope, 42);
    expect(mock.mintCount()).toBe(4);
  });

  it('deduplicates concurrent in-flight token mints for the same repository scope', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({ clock, mintDelayMs: 25 });
    const client = new GitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    const results = await Promise.all(
      Array.from({ length: 10 }, () => client.getIssue(defaultScope, 1)),
    );
    expect(results).toHaveLength(10);
    expect(results.every((item) => item.id === '30')).toBe(true);
    expect(mock.mintCount()).toBe(1);

    // Different repositoryId mints a distinctly scoped token.
    const otherRepoScope: SharedRepositoryIdentity = {
      ...defaultScope,
      repositoryId: '21',
    };
    await client.token(otherRepoScope);
    expect(mock.mintCount()).toBe(2);
  });

  it('re-verifies live installation standing on verifyRepository and evicts cached tokens on suspension', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({ clock });
    const client = new GitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    await client.verifyRepository(defaultScope);
    await client.getIssue(defaultScope, 1);
    expect(mock.mintCount()).toBe(1);

    mock.state.suspendedAt = '2026-07-01T12:01:00.000Z';
    await expect(client.verifyRepository(defaultScope)).rejects.toSatisfy(
      (err: unknown) => err instanceof GitHubFailure && err.code === 'FORBIDDEN' && err.definitive,
    );
  });
});

describe('GitHubClient.scanEligibleIssues filtered query + ETag 304 cache', () => {
  it('queries open eligible-label issues and serves cached results on HTTP 304 without re-mapping', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({ clock });
    const client = new GitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    const authorize = vi.fn();
    const first = await client.scanEligibleIssues(defaultScope, 'postbox:ready', 1, authorize);
    expect(first).toEqual({
      issues: [
        {
          id: '30',
          number: 1,
          title: 'Eligible parent issue',
          body: 'Ship feature',
          state: 'open',
          labels: ['postbox'],
          pullRequest: false,
          appCreator: true,
        },
      ],
    });
    expect(authorize).toHaveBeenCalled();
    expect(mock.getBotLookupCount()).toBe(1);

    const issueCalls = () =>
      mock.calls.filter((c) => c.path === '/repos/owner/repo/issues' && c.method === 'GET');
    expect(issueCalls()).toHaveLength(1);
    expect(issueCalls()[0]!.search).toBe('?state=open&labels=postbox%3Aready&per_page=100&page=1');
    expect(issueCalls()[0]!.headers['if-none-match']).toBeUndefined();

    // Mutate returned array/object in caller to verify cache returns isolated clones.
    first.issues[0]!.labels.push('mutated-locally');

    // Clear trustedBotCache via spy check on issue() to prove 304 skips re-mapping completely.
    const issueMapSpy = vi.spyOn(
      client as unknown as { issue: (...args: unknown[]) => Promise<unknown> },
      'issue',
    );
    const second = await client.scanEligibleIssues(defaultScope, 'postbox:ready', 1);
    expect(issueCalls()).toHaveLength(2);
    expect(issueCalls()[1]!.headers['if-none-match']).toBe('"etag-v1"');
    expect(issueMapSpy).not.toHaveBeenCalled();
    expect(second.issues[0]!.labels).toEqual(['postbox']);
    expect(mock.mintCount()).toBe(1);

    // When remote ETag rotates, 200 refreshes the cached payload and ETag.
    mock.state.issues.push({
      id: 31,
      number: 2,
      title: 'Second eligible issue',
      body: 'Follow-up',
      state: 'open',
      labels: [{ name: 'postbox:ready' }],
      user: { login: 'octocat', type: 'User' },
    });
    mock.setEtag('"etag-v2"');

    const third = await client.scanEligibleIssues(defaultScope, 'postbox:ready', 1);
    expect(third.issues.map((i) => i.number)).toEqual([1, 2]);
    expect(issueMapSpy).toHaveBeenCalledTimes(2);

    issueMapSpy.mockClear();
    const fourth = await client.scanEligibleIssues(defaultScope, 'postbox:ready', 1);
    expect(issueCalls()[3]!.headers['if-none-match']).toBe('"etag-v2"');
    expect(fourth.issues.map((i) => i.number)).toEqual([1, 2]);
    expect(issueMapSpy).not.toHaveBeenCalled();
  });

  it('bounds the per-URL ETag cache to at most 256 entries via LRU eviction', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({ clock });
    const client = new GitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    for (let i = 0; i < 260; i++) {
      mock.setEtag(`"etag-${i}"`);
      await client.scanEligibleIssues(defaultScope, `label-${i}`, 1);
    }

    const internalMap = Reflect.get(client, 'eligibleScanEtagCache') as Map<string, unknown>;
    expect(internalMap.size).toBe(256);

    // Earliest entry (label-0) was evicted, while recent entry (label-259) remains cached.
    await client.scanEligibleIssues(defaultScope, 'label-0', 1);
    const label0Call = mock.calls.at(-1)!;
    expect(label0Call.headers['if-none-match']).toBeUndefined();

    await client.scanEligibleIssues(defaultScope, 'label-259', 1);
    const label259Call = mock.calls.at(-1)!;
    expect(label259Call.headers['if-none-match']).toBe('"etag-259"');
  });
});

describe('PipelineGitHubClient PR status & auto-merge (getPullRequestStatus / mergePullRequestIfReady)', () => {
  const headSha = 'a'.repeat(40);
  const mergeSha = 'c'.repeat(40);

  it('reads pull request status and enforces same-repository identity guards', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({ clock });
    const client = new PipelineGitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    mock.state.pr.merge_commit_sha = 'b'.repeat(40);
    const status = await client.getPullRequestStatus(defaultScope, 42);
    expect(status).toEqual({
      number: 42,
      url: 'https://github.com/owner/repo/pull/42',
      headBranch: 'postbox/run-1',
      headSha,
      baseBranch: 'main',
      state: 'open',
      merged: false,
      mergeCommitSha: 'b'.repeat(40),
      mergeable: true,
      mergeableState: 'clean',
    });

    // Fork / mismatched repository ID is rejected as FORBIDDEN.
    mock.state.pr.head.repo.id = 999;
    await expect(client.getPullRequestStatus(defaultScope, 42)).rejects.toSatisfy(
      (err: unknown) => err instanceof GitHubFailure && err.code === 'FORBIDDEN' && err.definitive,
    );
  });

  it('returns already-merged immediately without calling status checks, authorize, or PUT /merge', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({ clock });
    const client = new PipelineGitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    mock.state.pr.state = 'closed';
    mock.state.pr.merged = true;
    mock.state.pr.merge_commit_sha = mergeSha;

    const authorize = vi.fn();
    const result = await client.mergePullRequestIfReady(
      defaultScope,
      { prNumber: 42, expectedHeadSha: headSha },
      authorize,
    );
    expect(result).toEqual({ merged: true, sha: mergeSha });
    expect(authorize).not.toHaveBeenCalled();
    expect(mock.calls.some((c) => c.path.endsWith('/status'))).toBe(false);
    expect(mock.calls.some((c) => c.path.endsWith('/merge'))).toBe(false);
  });

  it('returns checks_pending and checks_failed when combined commit statuses are not green', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({ clock });
    const client = new PipelineGitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    const authorize = vi.fn();
    mock.state.commitStatus.payload = { state: 'pending', total_count: 1 };
    expect(
      await client.mergePullRequestIfReady(
        defaultScope,
        { prNumber: 42, expectedHeadSha: headSha },
        authorize,
      ),
    ).toEqual({ merged: false, reason: 'checks_pending' });

    mock.state.commitStatus.payload = { state: 'failure', total_count: 2 };
    expect(
      await client.mergePullRequestIfReady(
        defaultScope,
        { prNumber: 42, expectedHeadSha: headSha },
        authorize,
      ),
    ).toEqual({ merged: false, reason: 'checks_failed' });

    mock.state.commitStatus.payload = { state: 'error', total_count: 1 };
    expect(
      await client.mergePullRequestIfReady(
        defaultScope,
        { prNumber: 42, expectedHeadSha: headSha },
        authorize,
      ),
    ).toEqual({ merged: false, reason: 'checks_failed' });

    expect(authorize).not.toHaveBeenCalled();
    expect(mock.calls.some((c) => c.path.endsWith('/merge'))).toBe(false);
    expect(mock.mintCount()).toBe(1);
  });

  it('returns not_mergeable on closed PR, headSha mismatch, dirty PR, or HTTP 405/409 merge rejections', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({ clock });
    const client = new PipelineGitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    // Head SHA mismatch before PUT
    expect(
      await client.mergePullRequestIfReady(defaultScope, {
        prNumber: 42,
        expectedHeadSha: 'f'.repeat(40),
      }),
    ).toEqual({ merged: false, reason: 'not_mergeable' });

    // Merge conflict (mergeable: false)
    mock.state.pr.mergeable = false;
    mock.state.pr.mergeable_state = 'dirty';
    expect(
      await client.mergePullRequestIfReady(defaultScope, {
        prNumber: 42,
        expectedHeadSha: headSha,
      }),
    ).toEqual({ merged: false, reason: 'not_mergeable' });

    // Closed unmerged PR
    mock.state.pr.mergeable = true;
    mock.state.pr.mergeable_state = 'clean';
    mock.state.pr.state = 'closed';
    expect(
      await client.mergePullRequestIfReady(defaultScope, {
        prNumber: 42,
        expectedHeadSha: headSha,
      }),
    ).toEqual({ merged: false, reason: 'not_mergeable' });
    expect(mock.calls.some((c) => c.path.endsWith('/merge'))).toBe(false);

    // HTTP 405 from PUT /pulls/42/merge (branch protection / not mergeable)
    mock.state.pr.state = 'open';
    mock.state.mergeResponse = {
      httpStatus: 405,
      payload: { message: 'Pull Request is not mergeable' },
    };
    expect(
      await client.mergePullRequestIfReady(defaultScope, {
        prNumber: 42,
        expectedHeadSha: headSha,
      }),
    ).toEqual({ merged: false, reason: 'not_mergeable' });

    // HTTP 409 from PUT /pulls/42/merge (head branch modified concurrently)
    mock.state.mergeResponse = {
      httpStatus: 409,
      payload: { message: 'Head branch was modified' },
    };
    expect(
      await client.mergePullRequestIfReady(defaultScope, {
        prNumber: 42,
        expectedHeadSha: headSha,
      }),
    ).toEqual({ merged: false, reason: 'not_mergeable' });
  });

  it('executes squash merge with head SHA fencing and proceeds when /status returns 0 checks or 403', async () => {
    const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
    const mock = await startMockGitHub({
      clock,
      installationPermissions: {
        issues: 'write',
        metadata: 'read',
        contents: 'read',
        pull_requests: 'write',
      },
    });
    const client = new PipelineGitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );

    // GitHub returns state: 'pending' with total_count: 0 when no legacy commit statuses exist.
    mock.state.commitStatus = {
      httpStatus: 200,
      payload: { state: 'pending', total_count: 0, statuses: [] },
    };
    const authorize = vi.fn();
    const first = await client.mergePullRequestIfReady(
      defaultScope,
      { prNumber: 42, expectedHeadSha: headSha },
      authorize,
    );
    expect(first).toEqual({ merged: true, sha: mergeSha });
    expect(authorize).toHaveBeenCalledTimes(1);

    const mergeCalls = () =>
      mock.calls.filter((c) => c.path === '/repos/owner/repo/pulls/42/merge');
    expect(mergeCalls()).toHaveLength(1);
    expect(mergeCalls()[0]!.method).toBe('PUT');
    expect(mergeCalls()[0]!.body).toEqual({
      sha: headSha,
      merge_method: 'squash',
    });

    // Also succeeds when /commits/:sha/status returns 403 (statuses permission not granted on token).
    mock.state.commitStatus = {
      httpStatus: 403,
      payload: { message: 'Resource not accessible by integration' },
    };
    const second = await client.mergePullRequestIfReady(
      defaultScope,
      { prNumber: 42, expectedHeadSha: headSha, mergeMethod: 'rebase' },
      authorize,
    );
    expect(second).toEqual({ merged: true, sha: mergeSha });
    expect(mergeCalls()).toHaveLength(2);
    expect(mergeCalls()[1]!.body).toEqual({
      sha: headSha,
      merge_method: 'rebase',
    });
    expect(mock.mintCount()).toBe(1);
  });
});

describe('PipelineGitHubClient CI registration grace window', () => {
  const now = new Date('2026-07-01T12:00:00.000Z');
  const input = { prNumber: 42, expectedHeadSha: 'a'.repeat(40) };
  const merged = { merged: true, sha: 'c'.repeat(40) };
  const pending = { merged: false, reason: 'checks_pending' };

  async function setup() {
    const clock = new FakeClock(now);
    const mock = await startMockGitHub({ clock });
    mock.state.pr.created_at = new Date(now.getTime() - 5_000).toISOString();
    mock.state.commitStatus.payload = { state: 'pending', total_count: 0, statuses: [] };
    const client = new PipelineGitHubClient(
      { baseUrl: mock.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey: pem },
      clock,
    );
    const authorize = vi.fn();
    const mergeCalls = () => mock.calls.filter((call) => call.path.endsWith('/merge'));
    return { clock, mock, client, authorize, mergeCalls };
  }

  it.each(['the grace window expires', 'a passing check appears'])(
    'waits for a five-second-old PR, then merges when %s',
    async (release) => {
      const { clock, mock, client, authorize, mergeCalls } = await setup();
      await expect(
        client.getPullRequestStatus(defaultScope, input.prNumber),
      ).resolves.toMatchObject({
        createdAt: '2026-07-01T11:59:55.000Z',
      });
      await expect(client.mergePullRequestIfReady(defaultScope, input, authorize)).resolves.toEqual(
        pending,
      );
      expect(authorize).not.toHaveBeenCalled();
      expect(mergeCalls()).toHaveLength(0);

      if (release === 'the grace window expires') {
        clock.advanceMs(25_000);
      } else {
        clock.advanceMs(1_000);
        mock.state.checkRuns.payload = {
          check_runs: [{ status: 'completed', conclusion: 'success' }],
        };
      }
      await expect(client.mergePullRequestIfReady(defaultScope, input, authorize)).resolves.toEqual(
        merged,
      );
      expect(authorize).toHaveBeenCalledTimes(1);
      expect(mergeCalls()).toMatchObject([
        { method: 'PUT', body: { sha: input.expectedHeadSha, merge_method: 'squash' } },
      ]);
      expect(mock.calls.filter((call) => call.path.endsWith('/status'))).toHaveLength(2);
      expect(mock.calls.filter((call) => call.path.endsWith('/check-runs'))).toHaveLength(2);
    },
  );

  it.each([
    [-5_001, true],
    [-5_000, false],
    [-4_999, false],
    [0, false],
    [29_999, false],
    [30_000, true],
    [30_001, true],
    [60_000, true],
  ] as const)('handles age %i ms with merged=%s', async (ageMs, shouldMerge) => {
    const { mock, client, authorize, mergeCalls } = await setup();
    mock.state.pr.created_at = new Date(now.getTime() - ageMs).toISOString();
    await expect(client.mergePullRequestIfReady(defaultScope, input, authorize)).resolves.toEqual(
      shouldMerge ? merged : pending,
    );
    expect(authorize).toHaveBeenCalledTimes(shouldMerge ? 1 : 0);
    expect(mergeCalls()).toHaveLength(shouldMerge ? 1 : 0);
  });

  it.each([undefined, null, '', 'not-a-date', '2026-99-99T12:00:00Z', 5_000, {}])(
    'preserves merging without a valid creation timestamp: %j',
    async (createdAt) => {
      const { mock, client, authorize, mergeCalls } = await setup();
      mock.state.pr.created_at = createdAt;
      await expect(
        client.getPullRequestStatus(defaultScope, input.prNumber),
      ).resolves.not.toHaveProperty('createdAt');
      await expect(client.mergePullRequestIfReady(defaultScope, input, authorize)).resolves.toEqual(
        merged,
      );
      expect(authorize).toHaveBeenCalledTimes(1);
      expect(mergeCalls()).toHaveLength(1);
    },
  );

  it.each([
    { state: 'success', total_count: 0 },
    { state: 'success', statuses: [] },
    { state: 'success' },
  ])('waits with zero or absent status count: %j', async (payload) => {
    const { mock, client, authorize, mergeCalls } = await setup();
    mock.state.commitStatus.payload = payload;
    await expect(client.mergePullRequestIfReady(defaultScope, input, authorize)).resolves.toEqual(
      pending,
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(mergeCalls()).toHaveLength(0);
  });

  it.each([
    { state: 'success', total_count: 1 },
    { state: 'success', statuses: [{ context: 'ci/test', state: 'success' }] },
  ])('merges immediately with registered passing statuses: %j', async (payload) => {
    const { mock, client, authorize, mergeCalls } = await setup();
    mock.state.commitStatus.payload = payload;
    await expect(client.mergePullRequestIfReady(defaultScope, input, authorize)).resolves.toEqual(
      merged,
    );
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(mergeCalls()).toHaveLength(1);
  });

  it.each([
    [403, 200],
    [404, 200],
    [200, 403],
    [200, 404],
    [403, 403],
    [404, 404],
  ])(
    'skips the grace window for status HTTP %i and checks HTTP %i',
    async (statusCode, checksCode) => {
      const { mock, client, authorize, mergeCalls } = await setup();
      mock.state.commitStatus.httpStatus = statusCode;
      mock.state.checkRuns.httpStatus = checksCode;
      await expect(client.mergePullRequestIfReady(defaultScope, input, authorize)).resolves.toEqual(
        merged,
      );
      expect(authorize).toHaveBeenCalledTimes(1);
      expect(mergeCalls()).toHaveLength(1);
    },
  );

  it.each([
    ['pending', 'checks_pending'],
    ['failure', 'checks_failed'],
    ['error', 'checks_failed'],
  ] as const)('preserves registered %s status handling', async (state, reason) => {
    const { mock, client, authorize, mergeCalls } = await setup();
    mock.state.commitStatus.payload = { state, total_count: 1 };
    mock.state.checkRuns.httpStatus = 403;
    await expect(client.mergePullRequestIfReady(defaultScope, input, authorize)).resolves.toEqual({
      merged: false,
      reason,
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(mergeCalls()).toHaveLength(0);
  });

  it.each([
    ['in_progress', null, 'checks_pending'],
    ['completed', 'failure', 'checks_failed'],
  ] as const)(
    'preserves %s/%s check handling despite a status bypass',
    async (status, conclusion, reason) => {
      const { mock, client, authorize, mergeCalls } = await setup();
      mock.state.commitStatus.httpStatus = 403;
      mock.state.checkRuns.payload = { check_runs: [{ status, conclusion }] };
      await expect(client.mergePullRequestIfReady(defaultScope, input, authorize)).resolves.toEqual(
        {
          merged: false,
          reason,
        },
      );
      expect(authorize).not.toHaveBeenCalled();
      expect(mergeCalls()).toHaveLength(0);
    },
  );
});
