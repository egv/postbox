import * as childProcess from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubClient, GitHubFailure, GitHubIssueUnavailable } from '../../src/adapters/github';
import {
  probeCleanMergeTree,
  runGit,
  type CleanMergeTreeOptions,
  type CleanMergeTreeResult,
} from '../../src/adapters/git-guards';
import { FakeClock } from '../../src/domain/clock';
import type { SharedRepositoryIdentity } from '../../src/domain/shared';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const baseUrl = 'https://github.example.test/api/v3';
const scope: SharedRepositoryIdentity = {
  installationId: '10',
  repositoryId: '20',
  owner: 'owner',
  repository: 'repo',
};
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
interface RequestRecord {
  path: string;
  method: string;
  headers: Headers;
  body: string | undefined;
}
function json(value: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
function mockGitHub() {
  const calls: RequestRecord[] = [];
  const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
  let tokenCount = 0;
  const state = {
    etag: '"issue-v1"' as string | undefined,
    title: 'Initial issue',
    labels: ['postbox:ready'],
    overrides: {} as Record<string, unknown>,
    respond: undefined as
      ((call: RequestRecord) => Response | undefined | Promise<Response | undefined>) | undefined,
  };
  const rawIssue = (call: RequestRecord, number: number) => ({
    id: String(1000 + number),
    number,
    title: state.title,
    body: 'Issue body',
    state: 'open',
    labels: state.labels.map((name) => ({ name })),
    repository_url: baseUrl + call.path.split('/issues/')[0],
    html_url: `https://github.example.test${call.path.replace('/repos', '')}`,
    user: { id: '90', login: 'octocat', type: 'User' },
    ...state.overrides,
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const call: RequestRecord = {
        path: url.pathname.slice('/api/v3'.length),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? init.body : undefined,
      };
      calls.push(call);
      const response = await state.respond?.(call);
      if (response) return response;
      if (call.path === '/app') return json({ id: '1', slug: 'fixture-app' });
      const installation = call.path.match(/^\/app\/installations\/(\d+)$/);
      if (installation)
        return json({
          id: installation[1],
          app_id: '1',
          suspended_at: null,
          permissions: { issues: 'write', metadata: 'read' },
        });
      if (/^\/app\/installations\/\d+\/access_tokens$/.test(call.path))
        return json({
          token: `token-${++tokenCount}`,
          expires_at: '2026-07-01T13:00:00.000Z',
          permissions: { issues: 'write', metadata: 'read' },
        });
      if (call.path === '/users/fixture-app%5Bbot%5D')
        return json({ id: '91', login: 'fixture-app[bot]', type: 'Bot' });
      const issue = call.path.match(/^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)(\/labels)?$/);
      if (issue) {
        if (call.method === 'PATCH')
          return json({ ...rawIssue(call, Number(issue[1])), ...JSON.parse(call.body!) });
        if (call.method === 'PUT' && issue[2])
          return json((JSON.parse(call.body!) as { labels: string[] }).labels);
        if (call.method === 'GET') {
          if (state.etag && call.headers.get('if-none-match') === state.etag)
            return new Response(null, { status: 304, headers: { etag: state.etag } });
          return json(
            rawIssue(call, Number(issue[1])),
            200,
            state.etag ? { etag: state.etag } : undefined,
          );
        }
      }
      throw new Error(`Unexpected mock request: ${call.method} ${call.path}`);
    }),
  );
  const client = new GitHubClient(
    { baseUrl, appId: '1', appSlug: 'fixture-app', privateKey },
    clock,
  );
  return {
    client,
    state,
    calls,
    rawIssue,
    tokenCount: () => tokenCount,
    issueCalls: () =>
      calls.filter((call) => call.method === 'GET' && /\/issues\/\d+$/.test(call.path)),
  };
}

describe('GitHubClient.getIssue conditional requests', () => {
  it('preserves canonical HTML URL casing when repository names differ only by case', async () => {
    const mock = mockGitHub();
    mock.state.overrides.html_url = 'https://github.example.test/Owner/Repo/issues/1';
    expect(await mock.client.getIssue(scope, 1)).toHaveProperty(
      'htmlUrl',
      'https://github.example.test/Owner/Repo/issues/1',
    );
  });

  it.each([
    'javascript:alert(1)',
    'https://attacker.example/owner/repo/issues/1',
    'https://github.example.test/owner/other/issues/1',
    'https://github.example.test/owner/repo/issues/2',
    'https://user:secret@github.example.test/owner/repo/issues/1',
  ])('does not preserve an untrusted issue HTML URL %s', async (htmlUrl) => {
    const mock = mockGitHub();
    mock.state.overrides.html_url = htmlUrl;
    expect(await mock.client.getIssue(scope, 1)).not.toHaveProperty('htmlUrl');
  });

  it('reuses validated data on 304 without reading, parsing, or mapping a payload and returns clones', async () => {
    const mock = mockGitHub();
    const first = await mock.client.getIssue(scope, 1);
    expect(first).toMatchObject({
      number: 1,
      title: 'Initial issue',
      labels: ['postbox:ready'],
      htmlUrl: 'https://github.example.test/owner/repo/issues/1',
    });
    expect(mock.issueCalls()[0]!.headers.has('if-none-match')).toBe(false);
    first.title = 'Caller edit';
    first.labels.push('caller label');
    const read = vi.fn(() => {
      throw new Error('A 304 payload must not be read');
    });
    const cancel = vi.fn(async () => {});
    mock.state.respond = (call) => {
      if (!call.path.endsWith('/issues/1')) return undefined;
      const response = new Response(null, { status: 304 });
      Object.defineProperty(response, 'body', { value: { getReader: read, cancel } });
      return response;
    };
    const mapping = vi.spyOn(
      mock.client as unknown as { issue: (...args: unknown[]) => Promise<unknown> },
      'issue',
    );
    const parsing = vi.spyOn(JSON, 'parse');
    const second = await mock.client.getIssue(scope, 1);
    const parseCount = parsing.mock.calls.length;
    parsing.mockRestore();
    expect(parseCount).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(mapping).not.toHaveBeenCalled();
    expect(mock.issueCalls()[1]!.headers.get('if-none-match')).toBe('"issue-v1"');
    expect(second).toMatchObject({ title: 'Initial issue', labels: ['postbox:ready'] });
    expect(second).not.toBe(first);
    expect(second.labels).not.toBe(first.labels);
    second.labels.splice(0);
    second.body = 'Another caller edit';
    expect(await mock.client.getIssue(scope, 1)).toMatchObject({
      body: 'Issue body',
      labels: ['postbox:ready'],
    });
    expect(mock.tokenCount()).toBe(1);
  });
  it('replaces cached 200 data and removes the validator when a later 200 omits its ETag', async () => {
    const mock = mockGitHub();
    await mock.client.getIssue(scope, 1);
    mock.state.etag = '"issue-v2"';
    mock.state.title = 'Updated issue';
    expect(await mock.client.getIssue(scope, 1)).toHaveProperty('title', 'Updated issue');
    await mock.client.getIssue(scope, 1);
    expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe('"issue-v2"');
    mock.state.etag = undefined;
    mock.state.title = 'Uncached issue';
    expect(await mock.client.getIssue(scope, 1)).toHaveProperty('title', 'Uncached issue');
    await mock.client.getIssue(scope, 1);
    expect(mock.issueCalls().at(-1)!.headers.has('if-none-match')).toBe(false);
  });
  it('uses the replacement ETag returned with a 304 for the next conditional request', async () => {
    const mock = mockGitHub();
    await mock.client.getIssue(scope, 1);
    mock.state.respond = (call) =>
      call.path.endsWith('/issues/1')
        ? new Response(null, { status: 304, headers: { etag: '"issue-v2"' } })
        : undefined;
    expect(await mock.client.getIssue(scope, 1)).toHaveProperty('title', 'Initial issue');
    expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe('"issue-v1"');
    await mock.client.getIssue(scope, 1);
    expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe('"issue-v2"');
  });
  it.each(['not-modified', 'new-etag', 'no-etag'] as const)(
    'does not let a delayed %s response overwrite a newer completed read',
    async (responseKind) => {
      for (const newerEtag of ['"issue-v2"', undefined]) {
        const mock = mockGitHub();
        await mock.client.getIssue(scope, 1);
        let release!: (response: Response) => void;
        let started!: () => void;
        const pendingResponse = new Promise<Response>((resolve) => {
          release = resolve;
        });
        const requestStarted = new Promise<void>((resolve) => {
          started = resolve;
        });
        mock.state.respond = (call) => {
          if (call.method !== 'GET' || !call.path.endsWith('/issues/1')) return undefined;
          started();
          return pendingResponse;
        };
        const pendingIssue = mock.client.getIssue(scope, 1);
        await requestStarted;
        const olderIssue = mock.rawIssue(mock.issueCalls().at(-1)!, 1);
        mock.state.respond = undefined;
        mock.state.etag = newerEtag;
        mock.state.title = 'Newer issue';
        expect(await mock.client.getIssue(scope, 1)).toHaveProperty('title', 'Newer issue');
        release(
          responseKind === 'not-modified'
            ? new Response(null, { status: 304 })
            : json(
                olderIssue,
                200,
                responseKind === 'new-etag' ? { etag: '"older-issue"' } : undefined,
              ),
        );
        expect(await pendingIssue).toHaveProperty('title', 'Initial issue');
        expect(await mock.client.getIssue(scope, 1)).toHaveProperty('title', 'Newer issue');
        expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe(newerEtag ?? null);
      }
    },
  );
  it('rejects an unsolicited 304 when no validated issue is cached', async () => {
    const mock = mockGitHub();
    mock.state.respond = (call) =>
      call.path.endsWith('/issues/1') ? new Response(null, { status: 304 }) : undefined;
    await expect(mock.client.getIssue(scope, 1)).rejects.toMatchObject({
      code: 'EXTERNAL_UNAVAILABLE',
      definitive: false,
    });
    mock.state.respond = undefined;
    expect(await mock.client.getIssue(scope, 1)).toHaveProperty('title', 'Initial issue');
    expect(mock.issueCalls().at(-1)!.headers.has('if-none-match')).toBe(false);
  });
  it('isolates cache entries by installation, repository ID, and issue number', async () => {
    const mock = mockGitHub();
    const coordinates = [
      { scope, number: 1 },
      { scope: { ...scope, installationId: '11' }, number: 1 },
      { scope: { ...scope, repositoryId: '21' }, number: 1 },
      { scope, number: 2 },
    ];
    for (const entry of coordinates) {
      await mock.client.getIssue(entry.scope, entry.number);
      expect(mock.issueCalls().at(-1)!.headers.has('if-none-match')).toBe(false);
    }
    for (const entry of coordinates) {
      expect(await mock.client.getIssue(entry.scope, entry.number)).toHaveProperty(
        'number',
        entry.number,
      );
      expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe('"issue-v1"');
    }
  });
  it('does not reuse cached repository validation after the repository URL changes', async () => {
    const mock = mockGitHub();
    await mock.client.getIssue(scope, 1);
    await mock.client.getIssue({ ...scope, owner: 'renamed-owner', repository: 'renamed-repo' }, 1);
    expect(mock.issueCalls().at(-1)!.headers.has('if-none-match')).toBe(false);
    expect(mock.issueCalls().at(-1)!.path).toBe('/repos/renamed-owner/renamed-repo/issues/1');
  });
  it('bounds the cache at 256 entries and evicts the least recently used entry, including 304 touches', async () => {
    const mock = mockGitHub();
    for (let number = 1; number <= 256; number++) await mock.client.getIssue(scope, number);
    await mock.client.getIssue(scope, 1);
    expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe('"issue-v1"');
    await mock.client.getIssue(scope, 257);
    for (const number of [1, 256, 257]) {
      await mock.client.getIssue(scope, number);
      expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe('"issue-v1"');
    }
    await mock.client.getIssue(scope, 2);
    expect(mock.issueCalls().at(-1)!.headers.has('if-none-match')).toBe(false);
  });
  it.each(['updateIssue', 'setLabels'] as const)(
    '%s invalidates only the affected cached issue',
    async (method) => {
      const mock = mockGitHub();
      const otherInstallation = { ...scope, installationId: '11' };
      const otherRepository = { ...scope, repositoryId: '21' };
      await mock.client.getIssue(scope, 1);
      await mock.client.getIssue(scope, 2);
      await mock.client.getIssue(otherInstallation, 1);
      await mock.client.getIssue(otherRepository, 1);
      const authorize = vi.fn();
      if (method === 'updateIssue') {
        expect(
          await mock.client.updateIssue(scope, 1, { title: 'Patched title' }, authorize),
        ).toHaveProperty('title', 'Patched title');
      } else await mock.client.setLabels(scope, 1, ['postbox:done'], authorize);
      expect(authorize).toHaveBeenCalledOnce();
      const mutation = mock.calls.at(-1)!;
      expect(mutation.method).toBe(method === 'updateIssue' ? 'PATCH' : 'PUT');
      expect(JSON.parse(mutation.body!)).toEqual(
        method === 'updateIssue' ? { title: 'Patched title' } : { labels: ['postbox:done'] },
      );
      await mock.client.getIssue(scope, 1);
      expect(mock.issueCalls().at(-1)!.headers.has('if-none-match')).toBe(false);
      for (const entry of [
        { scope, number: 2 },
        { scope: otherInstallation, number: 1 },
        { scope: otherRepository, number: 1 },
      ]) {
        await mock.client.getIssue(entry.scope, entry.number);
        expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe('"issue-v1"');
      }
    },
  );
  it.each([
    ['updateIssue', 200],
    ['updateIssue', 304],
    ['setLabels', 200],
    ['setLabels', 304],
  ] as const)(
    'does not undo %s invalidation when an earlier GET finishes with HTTP %i',
    async (method, status) => {
      const mock = mockGitHub();
      await mock.client.getIssue(scope, 1);
      let release!: (response: Response) => void;
      let started!: () => void;
      const pendingResponse = new Promise<Response>((resolve) => {
        release = resolve;
      });
      const requestStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      mock.state.respond = (call) => {
        if (call.method !== 'GET' || !call.path.endsWith('/issues/1')) return undefined;
        started();
        return pendingResponse;
      };
      const pendingIssue = mock.client.getIssue(scope, 1);
      await requestStarted;
      if (method === 'updateIssue') await mock.client.updateIssue(scope, 1, { title: 'Mutated' });
      else await mock.client.setLabels(scope, 1, ['mutated']);
      release(
        status === 304
          ? new Response(null, { status: 304 })
          : json(mock.rawIssue(mock.issueCalls().at(-1)!, 1), 200, { etag: '"late-response"' }),
      );
      await pendingIssue;
      mock.state.respond = undefined;
      await mock.client.getIssue(scope, 1);
      expect(mock.issueCalls().at(-1)!.headers.has('if-none-match')).toBe(false);
    },
  );
  it.each(['updateIssue', 'setLabels'] as const)(
    '%s preserves concurrent cache updates for unrelated issues and repository scopes',
    async (method) => {
      for (const target of [
        { scope, number: 2 },
        { scope: { ...scope, installationId: '11' }, number: 1 },
        { scope: { ...scope, repositoryId: '21' }, number: 1 },
      ]) {
        for (const responseKind of ['new-etag', 'no-etag', 'not-modified'] as const) {
          const mock = mockGitHub();
          await mock.client.getIssue(scope, 1);
          let release!: (response: Response) => void;
          let started!: () => void;
          const pendingResponse = new Promise<Response>((resolve) => {
            release = resolve;
          });
          const requestStarted = new Promise<void>((resolve) => {
            started = resolve;
          });
          mock.state.respond = (call) => {
            if (call.method !== 'GET' || !call.path.endsWith('/issues/1')) return undefined;
            started();
            return pendingResponse;
          };
          const pendingIssue = mock.client.getIssue(scope, 1);
          await requestStarted;
          if (method === 'updateIssue')
            await mock.client.updateIssue(target.scope, target.number, { title: 'Unrelated' });
          else await mock.client.setLabels(target.scope, target.number, ['unrelated']);
          release(
            responseKind === 'not-modified'
              ? new Response(null, { status: 304, headers: { etag: '"issue-v2"' } })
              : json(
                  mock.rawIssue(mock.issueCalls().at(-1)!, 1),
                  200,
                  responseKind === 'new-etag' ? { etag: '"issue-v2"' } : undefined,
                ),
          );
          await pendingIssue;
          mock.state.respond = undefined;
          await mock.client.getIssue(scope, 1);
          expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe(
            responseKind === 'no-etag' ? null : '"issue-v2"',
          );
        }
      }
    },
  );
  it.each(['updateIssue', 'setLabels'] as const)(
    '%s invalidates the cache when the mutation response cannot be parsed',
    async (method) => {
      const mock = mockGitHub();
      await mock.client.getIssue(scope, 1);
      mock.state.respond = (call) =>
        call.method === 'PATCH' || call.method === 'PUT'
          ? new Response('{', { status: 200 })
          : undefined;
      const mutation =
        method === 'updateIssue'
          ? mock.client.updateIssue(scope, 1, { title: 'Updated remotely' })
          : mock.client.setLabels(scope, 1, ['updated-remotely']);
      await expect(mutation).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
        definitive: false,
      });
      mock.state.respond = undefined;
      await mock.client.getIssue(scope, 1);
      expect(mock.issueCalls().at(-1)!.headers.has('if-none-match')).toBe(false);
    },
  );
  it.each(['updateIssue', 'setLabels'] as const)(
    '%s keeps cached data when authorization rejects the mutation before dispatch',
    async (method) => {
      const mock = mockGitHub();
      await mock.client.getIssue(scope, 1);
      const authorize = () => {
        throw new Error('Authorization revoked');
      };
      const callsBefore = mock.calls.length;
      const mutation =
        method === 'updateIssue'
          ? mock.client.updateIssue(scope, 1, { title: 'Rejected' }, authorize)
          : mock.client.setLabels(scope, 1, ['rejected'], authorize);
      await expect(mutation).rejects.toThrow('Authorization revoked');
      expect(mock.calls).toHaveLength(callsBefore);
      await mock.client.getIssue(scope, 1);
      expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe('"issue-v1"');
    },
  );
  it.each([
    ['repository identity', { repository_url: baseUrl + '/repos/another/repo' }, 'FORBIDDEN'],
    ['issue number', { number: 2 }, 'FORBIDDEN'],
    ['invalid issue number', { number: 0 }, 'FORBIDDEN'],
    ['invalid remote ID', { id: 'invalid' }, 'EXTERNAL_UNAVAILABLE'],
  ])('validates %s before caching', async (_name, overrides, code) => {
    const mock = mockGitHub();
    mock.state.overrides = overrides as Record<string, unknown>;
    await expect(mock.client.getIssue(scope, 1)).rejects.toMatchObject({ code });
    mock.state.overrides = {};
    await mock.client.getIssue(scope, 1);
    expect(mock.issueCalls().at(-1)!.headers.has('if-none-match')).toBe(false);
  });
  it('preserves pull request identity through ETag caching, 304 reuse, and defensive clones', async () => {
    const mock = mockGitHub();
    mock.state.overrides = { pull_request: { url: baseUrl + '/repos/owner/repo/pulls/1' } };
    const first = await mock.client.getIssue(scope, 1);
    expect(first).toMatchObject({ number: 1, pullRequest: true, labels: ['postbox:ready'] });
    expect(mock.issueCalls()[0]!.headers.has('if-none-match')).toBe(false);
    first.pullRequest = false;
    first.labels.push('caller label');
    mock.state.overrides = {};
    const mapping = vi.spyOn(
      mock.client as unknown as { issue: (...args: unknown[]) => Promise<unknown> },
      'issue',
    );
    const second = await mock.client.getIssue(scope, 1);
    expect(mock.issueCalls()[1]!.headers.get('if-none-match')).toBe('"issue-v1"');
    expect(mapping).not.toHaveBeenCalled();
    expect(second).toMatchObject({ number: 1, pullRequest: true, labels: ['postbox:ready'] });
    expect(second).not.toBe(first);
    expect(second.labels).not.toBe(first.labels);
    second.pullRequest = false;
    second.labels.splice(0);
    const third = await mock.client.getIssue(scope, 1);
    expect(mock.issueCalls()[2]!.headers.get('if-none-match')).toBe('"issue-v1"');
    expect(third).toMatchObject({ number: 1, pullRequest: true, labels: ['postbox:ready'] });
    expect(third).not.toBe(second);
    expect(third.labels).not.toBe(second.labels);
  });
  it.each([
    [404, 'NOT_FOUND', true],
    [403, 'FORBIDDEN', true],
    [429, 'RATE_LIMITED', true],
    [500, 'EXTERNAL_UNAVAILABLE', false],
  ] as const)(
    'preserves HTTP %i classification instead of returning stale cached data',
    async (status, code, definitive) => {
      const mock = mockGitHub();
      await mock.client.getIssue(scope, 1);
      mock.state.respond = (call) =>
        call.path.endsWith('/issues/1') ? json({}, status, { 'retry-after': '120' }) : undefined;
      const failure = await mock.client.getIssue(scope, 1).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(GitHubFailure);
      expect(failure).toMatchObject({ code, definitive });
      expect(failure instanceof GitHubIssueUnavailable).toBe(status === 404);
      if (status === 429) expect(failure).toHaveProperty('retryAt', '2026-07-01T12:02:00.000Z');
    },
  );
  it('does not classify installation authentication 404 as a missing issue', async () => {
    const mock = mockGitHub();
    mock.state.respond = (call) =>
      call.path === '/app/installations/10' ? json({}, 404) : undefined;
    const failure = await mock.client.getIssue(scope, 1).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GitHubFailure);
    expect(failure).not.toBeInstanceOf(GitHubIssueUnavailable);
    expect(failure).toMatchObject({ code: 'NOT_FOUND', definitive: true });
    expect(mock.issueCalls()).toHaveLength(0);
  });
  it.each([404, 429])(
    'keeps bot-identity HTTP %i failures non-definitive and uncached',
    async (status) => {
      const mock = mockGitHub();
      mock.state.overrides = {
        user: { id: '91', login: 'fixture-app[bot]', type: 'Bot' },
        performed_via_github_app: null,
      };
      mock.state.respond = (call) =>
        call.path.startsWith('/users/') ? json({}, status) : undefined;
      const failure = await mock.client.getIssue(scope, 1).catch((error: unknown) => error);
      expect(failure).not.toBeInstanceOf(GitHubIssueUnavailable);
      expect(failure).toMatchObject({
        code: status === 429 ? 'RATE_LIMITED' : 'EXTERNAL_UNAVAILABLE',
        definitive: false,
      });
      mock.state.respond = undefined;
      expect(await mock.client.getIssue(scope, 1)).toHaveProperty('appCreator', true);
      expect(mock.issueCalls().at(-1)!.headers.has('if-none-match')).toBe(false);
    },
  );
  it('refreshes a rejected cached installation token and retries the conditional request once', async () => {
    const mock = mockGitHub();
    await mock.client.getIssue(scope, 1);
    mock.state.respond = (call) =>
      call.path.endsWith('/issues/1') && call.headers.get('authorization') === 'Bearer token-1'
        ? json({}, 401)
        : undefined;
    expect(await mock.client.getIssue(scope, 1)).toHaveProperty('title', 'Initial issue');
    expect(mock.tokenCount()).toBe(2);
    expect(mock.issueCalls()).toHaveLength(3);
    expect(mock.issueCalls().at(-1)!.headers.get('if-none-match')).toBe('"issue-v1"');
    expect(mock.issueCalls().at(-1)!.headers.get('authorization')).toBe('Bearer token-2');
  });
  it('keeps transport failures non-definitive without falling back to the cache', async () => {
    const mock = mockGitHub();
    await mock.client.getIssue(scope, 1);
    mock.state.respond = () => {
      throw new Error('Connection interrupted');
    };
    await expect(mock.client.getIssue(scope, 1)).rejects.toMatchObject({
      code: 'EXTERNAL_UNAVAILABLE',
      definitive: false,
    });
  });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await runGit(cwd, args)).stdout.trim();
}
const conflictPath = 'conflict space\tline\nü.txt';
async function mergeFixture(bare: boolean, conflicting: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'postbox-merge-tree-'));
  roots.push(root);
  const working = join(root, 'working');
  await mkdir(working);
  await git(working, 'init', '-b', 'main');
  await writeFile(join(working, conflictPath), 'original\n');
  await writeFile(join(working, 'stable.txt'), 'stable\n');
  await git(working, 'add', '.');
  await git(working, 'commit', '-m', 'Initial commit');
  const base = await git(working, 'rev-parse', 'HEAD');
  await git(working, 'checkout', '-b', 'left');
  await writeFile(join(working, conflictPath), 'left content\n');
  await writeFile(join(working, 'left.txt'), 'left addition\n');
  await git(working, 'add', '.');
  await git(working, 'commit', '-m', 'Left changes');
  const left = await git(working, 'rev-parse', 'HEAD');
  await git(working, 'checkout', '-b', 'right', base);
  if (conflicting) await writeFile(join(working, conflictPath), 'right content\n');
  await writeFile(join(working, 'right.txt'), 'right addition\n');
  await git(working, 'add', '.');
  await git(working, 'commit', '-m', 'Right changes');
  const right = await git(working, 'rev-parse', 'HEAD');
  let repository = working;
  if (bare) {
    repository = join(root, 'bare.git');
    await git(root, 'clone', '--bare', working, repository);
  } else {
    await writeFile(join(working, 'stable.txt'), 'staged change\n');
    await git(working, 'add', 'stable.txt');
    await writeFile(join(working, 'stable.txt'), 'unstaged change\n');
    await writeFile(join(working, 'untracked.txt'), 'untracked content\n');
  }
  return { root, repository, left, right };
}
async function filesUnder(
  directory: string,
  excluded: string[] = [],
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (excluded.includes(entry.name)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [nested, content] of Object.entries(await filesUnder(path)))
        files[entry.name + '/' + nested] = content;
    } else files[entry.name] = (await readFile(path)).toString('base64');
  }
  return files;
}
async function repositoryState(repository: string, bare: boolean) {
  const gitDirectory = await git(repository, 'rev-parse', '--absolute-git-dir');
  return {
    head: await git(repository, 'rev-parse', 'HEAD'),
    refs: await git(repository, 'show-ref', '--head'),
    metadata: await filesUnder(gitDirectory, ['objects']),
    worktree: bare ? undefined : await filesUnder(repository, ['.git']),
    status: bare
      ? undefined
      : (await runGit(repository, ['status', '--porcelain=v1', '-z'])).stdout,
  };
}
function mockMergeTreeOutput(stdout: string, code = 0) {
  vi.spyOn(childProcess, 'execFile').mockImplementation(((...args: unknown[]) => {
    const command = args[1] as string[];
    const callback = args.at(-1) as (error: Error | null, stdout: Buffer) => void;
    queueMicrotask(() => {
      if (command.includes('merge-tree')) {
        callback(
          code ? Object.assign(new Error('Merge failed'), { code }) : null,
          Buffer.from(stdout),
        );
      } else callback(null, Buffer.from('a'.repeat(40) + '\n'));
    });
    return { stdin: new PassThrough() };
  }) as unknown as typeof childProcess.execFile);
}
describe('probeCleanMergeTree', () => {
  it.each([
    ['unterminated clean output', 'a'.repeat(40), 0, 'returned incomplete output'],
    ['empty output', '', 0, 'did not return a tree SHA'],
    ['invalid tree SHA', 'invalid\0', 0, 'did not return a tree SHA'],
    [
      'unexpected clean records',
      'a'.repeat(40) + '\0path\0\0',
      0,
      'returned unexpected clean records',
    ],
    ['extra clean terminator', 'a'.repeat(40) + '\0\0', 0, 'returned unexpected clean records'],
    [
      'truncated conflict section',
      'a'.repeat(40) + '\0path\0',
      1,
      'did not return conflict records',
    ],
  ] as const)('rejects %s as an execution failure', async (_name, stdout, code, message) => {
    mockMergeTreeOutput(stdout, code);
    await expect(
      probeCleanMergeTree({ repoPath: '/unused', baseRefOrSha: 'left', headRefOrSha: 'right' }),
    ).rejects.toThrow('Git merge-tree ' + message);
  });
  it.each([40, 64])('accepts a complete clean %i-character tree SHA', async (length) => {
    const treeSha = 'a'.repeat(length);
    mockMergeTreeOutput(treeSha + '\0');
    await expect(
      probeCleanMergeTree({ repoPath: '/unused', baseRefOrSha: 'left', headRefOrSha: 'right' }),
    ).resolves.toEqual({ clean: true, treeSha, conflictingPaths: [] });
  });
  it.each([{ paths: [] }, { paths: [conflictPath, 'second.txt', conflictPath] }])(
    'parses complete conflict records and excludes informational messages (paths=$paths)',
    async ({ paths }) => {
      const records = [
        'a'.repeat(40),
        ...paths,
        '',
        '1',
        conflictPath,
        'CONFLICT (contents)',
        'Conflict message\n',
      ];
      mockMergeTreeOutput(records.join('\0') + '\0', 1);
      await expect(
        probeCleanMergeTree({ repoPath: '/unused', baseRefOrSha: 'left', headRefOrSha: 'right' }),
      ).resolves.toEqual({ clean: false, conflictingPaths: [...new Set(paths)] });
    },
  );
  it.each([false, true])(
    'accepts commit SHAs and refs and returns a clean tree without changing repository state (bare=%s)',
    async (bare) => {
      const fixture = await mergeFixture(bare, false);
      const before = await repositoryState(fixture.repository, bare);
      let expectedTree: string | undefined;
      for (const [baseRefOrSha, headRefOrSha] of [
        [fixture.left, fixture.right],
        ['left', 'HEAD'],
        ['refs/heads/left', 'refs/heads/right'],
      ] as const) {
        const options: CleanMergeTreeOptions = {
          repoPath: fixture.repository,
          baseRefOrSha,
          headRefOrSha,
          timeoutMs: 10_000,
        };
        const result: CleanMergeTreeResult = await probeCleanMergeTree(options);
        expect(result).toEqual({
          clean: true,
          treeSha: expect.stringMatching(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
          conflictingPaths: [],
        });
        if (!result.clean || !result.treeSha) throw new Error('Expected a clean merge tree');
        if (expectedTree) expect(result.treeSha).toBe(expectedTree);
        expectedTree = result.treeSha;
        expect(await git(fixture.repository, 'cat-file', '-t', result.treeSha)).toBe('tree');
        expect(await git(fixture.repository, 'show', `${result.treeSha}:left.txt`)).toBe(
          'left addition',
        );
        expect(await git(fixture.repository, 'show', `${result.treeSha}:right.txt`)).toBe(
          'right addition',
        );
      }
      expect(await repositoryState(fixture.repository, bare)).toEqual(before);
    },
  );
  it.each([false, true])(
    'returns exact conflicting paths without changing repository state (bare=%s)',
    async (bare) => {
      const fixture = await mergeFixture(bare, true);
      const before = await repositoryState(fixture.repository, bare);
      for (const [baseRefOrSha, headRefOrSha] of [
        [fixture.left, fixture.right],
        ['left', 'HEAD'],
        ['refs/heads/left', 'refs/heads/right'],
      ] as const) {
        expect(
          await probeCleanMergeTree({ repoPath: fixture.repository, baseRefOrSha, headRefOrSha }),
        ).toEqual({ clean: false, conflictingPaths: [conflictPath] });
      }
      expect(await repositoryState(fixture.repository, bare)).toEqual(before);
    },
  );
  it('rejects execution failures and invalid inputs instead of classifying them as conflicts', async () => {
    const fixture = await mergeFixture(false, false);
    const before = await repositoryState(fixture.repository, false);
    const tree = await git(fixture.repository, 'rev-parse', 'HEAD^{tree}');
    for (const revision of ['f'.repeat(40), 'missing-branch', '--help', tree]) {
      for (const refs of [
        { baseRefOrSha: revision, headRefOrSha: 'HEAD' },
        { baseRefOrSha: 'left', headRefOrSha: revision },
      ]) {
        await expect(
          probeCleanMergeTree({ repoPath: fixture.repository, ...refs }),
        ).rejects.toThrow('git rev-parse failed');
      }
    }
    await expect(
      probeCleanMergeTree({
        repoPath: fixture.root,
        baseRefOrSha: fixture.left,
        headRefOrSha: fixture.right,
      }),
    ).rejects.toThrow('git rev-parse failed');
    const unrelated = await git(fixture.repository, 'commit-tree', tree, '-m', 'Unrelated root');
    await expect(
      probeCleanMergeTree({
        repoPath: fixture.repository,
        baseRefOrSha: fixture.left,
        headRefOrSha: unrelated,
      }),
    ).rejects.toThrow('git merge-tree failed');
    expect(await repositoryState(fixture.repository, false)).toEqual(before);
  });

  it.each(['rev-parse', 'merge-tree'])(
    'forwards the optional timeout and rejects a killed %s process instead of returning a conflict',
    async (timedOutCommand) => {
      const execute = vi.spyOn(childProcess, 'execFile').mockImplementation(((
        ...args: unknown[]
      ) => {
        const command = args[1] as string[];
        const callback = args.at(-1) as (error: Error | null, stdout: Buffer) => void;
        queueMicrotask(() => {
          if (!command.includes(timedOutCommand)) {
            const sha = command.at(-1) === 'left^{commit}' ? 'a'.repeat(40) : 'b'.repeat(40);
            callback(null, Buffer.from(sha + '\n'));
            return;
          }
          callback(
            Object.assign(new Error('Timed out'), { signal: 'SIGKILL', killed: true }),
            Buffer.alloc(0),
          );
        });
        return { stdin: new PassThrough() };
      }) as unknown as typeof childProcess.execFile);
      await expect(
        probeCleanMergeTree({
          repoPath: '/unused',
          baseRefOrSha: 'left',
          headRefOrSha: 'HEAD',
          timeoutMs: 42,
        }),
      ).rejects.toThrow(`git ${timedOutCommand} failed (SIGKILL)`);
      for (const call of execute.mock.calls) {
        expect(call[2]).toMatchObject({ timeout: 42, killSignal: 'SIGKILL' });
      }
      expect(execute.mock.calls[0]![1]).toEqual(
        expect.arrayContaining(['rev-parse', '--verify', '--end-of-options', 'left^{commit}']),
      );
      if (timedOutCommand === 'merge-tree') {
        expect(execute).toHaveBeenCalledTimes(3);
        expect(execute.mock.calls[1]![1]).toEqual(
          expect.arrayContaining(['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}']),
        );
        expect(execute.mock.calls[2]![1]).toEqual(
          expect.arrayContaining([
            'merge-tree',
            '--write-tree',
            '--name-only',
            '-z',
            'a'.repeat(40),
            'b'.repeat(40),
          ]),
        );
      } else {
        expect(
          execute.mock.calls.every((call) => !(call[1] as string[]).includes('merge-tree')),
        ).toBe(true);
      }
    },
  );
});
