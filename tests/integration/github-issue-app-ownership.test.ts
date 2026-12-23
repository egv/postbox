import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GitHubClient,
  GitHubFailure,
  GitHubIssueUnavailable,
  PipelineGitHubClient,
} from '../../src/adapters/github';
import type { SharedRepositoryIdentity } from '../../src/domain/shared';
import { envelope, tenant } from '../helpers/shared-026';
import { githubHarness, type GitHubHarness } from '../helpers/shared-026.github';

const scope: SharedRepositoryIdentity = {
  installationId: '10',
  repositoryId: '20',
  owner: 'owner',
  repository: 'repo',
};
const botLogin = 'fixture-app[bot]';
const botPath = `/users/${encodeURIComponent(botLogin)}`;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!();
});

function installBotUserRoute(
  h: GitHubHarness,
  handler: () => Response | Promise<Response> = () =>
    new Response(JSON.stringify({ id: 707001, login: botLogin, type: 'Bot' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
) {
  const realFetch = globalThis.fetch;
  const botCalls: Array<{ path: string; authorization: string | null }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl);
    if (url.origin === h.baseUrl && url.pathname === botPath) {
      const headers = new Headers(init?.headers);
      botCalls.push({ path: url.pathname, authorization: headers.get('authorization') });
      return handler();
    }
    return realFetch(input, init);
  });
  return botCalls;
}

async function createPipelineClient(h: GitHubHarness) {
  const privateKey = await readFile(h.githubSettings.privateKeyFile, 'utf8');
  return new PipelineGitHubClient(
    { baseUrl: h.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey },
    h.clock,
  );
}

describe('GitHub issue App ownership reconciliation', () => {
  it('resolves appCreator via cached /users/{encoded slug[bot]} when performed_via_github_app is null or omitted', async () => {
    const h = await githubHarness();
    cleanups.push(h.close);
    const botCalls = installBotUserRoute(h);
    const client = await createPipelineClient(h);

    h.issues.push(
      {
        id: '101',
        number: 2,
        title: 'Null app meta',
        body: 'body',
        state: 'open',
        labels: [],
        user: { id: 707001, login: botLogin, type: 'Bot' },
        performed_via_github_app: null,
        repository_url: `${h.baseUrl}/repos/owner/repo`,
      },
      {
        id: '102',
        number: 3,
        title: 'Omitted app meta',
        body: 'body',
        state: 'open',
        labels: [],
        user: { id: 707001, login: botLogin, type: 'Bot' },
        repository_url: `${h.baseUrl}/repos/owner/repo`,
      },
    );
    h.parents.set('102', '101');

    expect((await client.listIssues(scope)).slice(1).map((i) => i.appCreator)).toEqual([
      true,
      true,
    ]);
    expect((await client.getIssue(scope, 2)).appCreator).toBe(true);
    expect((await client.getIssue(scope, 3)).appCreator).toBe(true);
    expect((await client.getIssueDetails(scope, 3)).appCreator).toBe(true);
    expect((await client.findIssue(scope, '102')).appCreator).toBe(true);
    expect((await client.parent(scope, 3))?.appCreator).toBe(true);
    expect((await client.scanIssues(scope, 1)).issues.slice(1).map((i) => i.appCreator)).toEqual([
      true,
      true,
    ]);

    expect(botCalls).toEqual([
      { path: '/users/fixture-app%5Bbot%5D', authorization: 'Bearer fake-installation-token' },
    ]);
  });

  it('preserves explicit valid performed_via_github_app and rejects malformed/mismatched controls without /users fallback', async () => {
    const h = await githubHarness();
    cleanups.push(h.close);
    const botCalls = installBotUserRoute(h);
    const client = await createPipelineClient(h);

    const makeIssue = (
      number: number,
      user: Record<string, unknown> | null,
      appMeta?: unknown,
      includeAppMeta = true,
    ) => ({
      id: String(200 + number),
      number,
      title: `Issue ${number}`,
      body: 'body',
      state: 'open',
      labels: [],
      user,
      repository_url: `${h.baseUrl}/repos/owner/repo`,
      ...(includeAppMeta ? { performed_via_github_app: appMeta } : {}),
    });

    h.issues.push(
      // Explicit valid without user.id stays true with zero lookup.
      makeIssue(2, { login: botLogin, type: 'Bot' }, { id: 1 }),
      // Explicit non-null bad/mismatched values must fail closed with zero lookup.
      makeIssue(3, { id: 707001, login: botLogin, type: 'Bot' }, false),
      makeIssue(4, { id: 707001, login: botLogin, type: 'Bot' }, {}),
      makeIssue(5, { id: 707001, login: botLogin, type: 'Bot' }, { id: 0 }),
      makeIssue(6, { id: 707001, login: botLogin, type: 'Bot' }, { id: 2 }),
      makeIssue(7, { id: 707001, login: botLogin, type: 'Bot' }, { id: 1, slug: 'other-app' }),
      // Missing/invalid author identity never triggers lookup.
      makeIssue(8, null, null),
      makeIssue(9, { id: 707001, login: botLogin, type: 'User' }, null),
      makeIssue(10, { id: 707001, login: 'other-app[bot]', type: 'Bot' }, undefined, false),
      makeIssue(11, { login: botLogin, type: 'Bot' }, null),
      makeIssue(12, { id: 0, login: botLogin, type: 'Bot' }, null),
    );

    const listed = await client.listIssues(scope);
    expect(listed.slice(1).map((i) => i.appCreator)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(botCalls).toHaveLength(0);

    // Mismatched >53-bit bot ID neighbor returns false while exact match returns true.
    const largeId = '9007199254740993';
    const neighborId = '9007199254740992';
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const rawUrl =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl);
      if (url.origin === h.baseUrl && url.pathname === botPath) {
        return new Response(`{"id":${largeId},"login":"${botLogin}","type":"Bot"}`, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.origin === h.baseUrl && url.pathname === '/repos/owner/repo/issues/13') {
        return new Response(
          `{"id":313,"number":13,"title":"neighbor","body":"b","state":"open","labels":[],"user":{"id":${neighborId},"login":"${botLogin}","type":"Bot"},"performed_via_github_app":null,"repository_url":"${h.baseUrl}/repos/owner/repo"}`,
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return realFetch(input, init);
    });
    expect((await client.getIssue(scope, 13)).appCreator).toBe(false);
  });

  it('fails closed on /users errors without GitHubIssueUnavailable or broadening comment/PR ownership', async () => {
    const h = await githubHarness();
    cleanups.push(h.close);
    h.issues.push(
      {
        id: '401',
        number: 2,
        title: 'Bot issue',
        body: 'body',
        state: 'open',
        labels: [],
        user: { id: 707001, login: botLogin, type: 'Bot' },
        performed_via_github_app: null,
        repository_url: `${h.baseUrl}/repos/owner/repo`,
      },
      {
        id: '402',
        number: 3,
        title: 'Child issue',
        body: 'body',
        state: 'open',
        labels: [],
        user: { id: 707001, login: botLogin, type: 'Bot' },
        performed_via_github_app: null,
        repository_url: `${h.baseUrl}/repos/owner/repo`,
      },
      {
        id: '403',
        number: 4,
        title: 'PR item',
        body: 'body',
        state: 'open',
        labels: [],
        pull_request: { url: `${h.baseUrl}/repos/owner/repo/pulls/4` },
        user: { id: 707001, login: botLogin, type: 'Bot' },
        performed_via_github_app: null,
        repository_url: `${h.baseUrl}/repos/owner/repo`,
      },
    );
    h.parents.set('402', '401');
    h.comments.push({
      id: '501',
      body: 'comment without app meta',
      user: { id: 707001, login: botLogin, type: 'Bot' },
      performed_via_github_app: null,
    });

    const botCalls = installBotUserRoute(h, () => new Response('{}', { status: 404 }));
    const privateKey = await readFile(h.githubSettings.privateKeyFile, 'utf8');
    const failingClient = new PipelineGitHubClient(
      { baseUrl: h.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey },
      h.clock,
    );

    // Direct missing issue 404 stays GitHubIssueUnavailable, while /users 404 is non-definitive EXTERNAL_UNAVAILABLE.
    await expect(failingClient.getIssue(scope, 999)).rejects.toBeInstanceOf(GitHubIssueUnavailable);
    for (const op of [
      () => failingClient.getIssue(scope, 2),
      () => failingClient.getIssueDetails(scope, 2),
      () => failingClient.parent(scope, 3),
    ]) {
      await expect(op()).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof GitHubFailure &&
          !(err instanceof GitHubIssueUnavailable) &&
          err.code === 'EXTERNAL_UNAVAILABLE' &&
          err.definitive === false,
      );
    }

    // Failure is not cached: subsequent valid /users lookup succeeds.
    vi.restoreAllMocks();
    const okCalls = installBotUserRoute(h);
    expect((await failingClient.getIssue(scope, 2)).appCreator).toBe(true);
    expect(okCalls).toHaveLength(1);
    expect(botCalls).toHaveLength(3);

    // PR and comment ownership remain strict and make zero /users calls.
    const freshClient = new GitHubClient(
      { baseUrl: h.baseUrl, appId: '1', appSlug: 'fixture-app', privateKey },
      h.clock,
    );
    expect((await freshClient.getIssue(scope, 4)).appCreator).toBe(false);
    expect((await freshClient.comments(scope, 2))[0]?.appCreator).toBe(false);
    expect(okCalls).toHaveLength(1);
  });

  it('reconciles a prior uncertain projection with null/omitted performed_via_github_app without duplicate creates', async () => {
    const h = await githubHarness();
    cleanups.push(h.close);
    const botCalls = installBotUserRoute(h);

    await h.bootstrap();
    const admitted = await h.admit();
    expect(admitted.status).toBe(200);
    const runId = String(admitted.body.runId);
    const { input } = await h.planning();
    expect((await h.request('plan', input, 'fake-contributor')).status).toBe(200);

    const run = h.store.getSharedRun(tenant, runId)!;
    const issueIntents = run.projection!.intents.filter((i) => i.kind === 'issue');
    expect(issueIntents.length).toBeGreaterThanOrEqual(2);

    issueIntents.forEach((intent, index) => {
      h.issues.push({
        id: String(600 + index),
        number: 2 + index,
        title: intent.title,
        body: intent.body,
        state: 'open',
        labels: [],
        user: { id: 707001, login: botLogin, type: 'Bot' },
        ...(index === 0 ? { performed_via_github_app: null } : {}),
        repository_url: `${h.baseUrl}/repos/owner/repo`,
      });
      intent.state = 'uncertain';
      intent.generation = 1;
      intent.owner = 'prior-owner';
      intent.lastError = 'UNCERTAIN';
    });
    run.projectionState = 'uncertain';
    h.store.putSharedRun(run);

    const reconciled = await h.request('reconcile', { ...envelope('adopt-uncertain'), runId });
    expect(reconciled.status).toBe(200);
    expect(reconciled.body).toMatchObject({ runId, uncertain: 0, pending: 0, blocked: 0 });
    expect(
      h.calls.filter((c) => c.method === 'POST' && c.path === '/repos/owner/repo/issues'),
    ).toHaveLength(0);
    expect(h.store.getSharedRun(tenant, runId)?.projectionState).toBe('confirmed');
    expect(botCalls).toHaveLength(1);
  });

  it('keeps createIssue uncertain without duplicate POST when post-201 /users lookup returns 429', async () => {
    const h = await githubHarness();
    cleanups.push(h.close);
    await h.bootstrap();
    const admitted = await h.admit();
    expect(admitted.status).toBe(200);
    const runId = String(admitted.body.runId);
    const { input } = await h.planning();
    expect((await h.request('plan', input, 'fake-contributor')).status).toBe(200);

    const realFetch = globalThis.fetch;
    let botThrottled = true;
    let interceptedPost = false;
    let targetBody = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (fetchInput, init) => {
      const rawUrl =
        typeof fetchInput === 'string'
          ? fetchInput
          : fetchInput instanceof URL
            ? fetchInput.href
            : fetchInput.url;
      const url = new URL(rawUrl);
      const method = (
        init?.method ?? (fetchInput instanceof Request ? fetchInput.method : 'GET')
      ).toUpperCase();
      if (url.origin === h.baseUrl && url.pathname === botPath) {
        return botThrottled
          ? new Response('{}', { status: 429, headers: { 'retry-after': '1' } })
          : Response.json({ id: 707001, login: botLogin, type: 'Bot' }, { status: 200 });
      }
      if (
        url.origin === h.baseUrl &&
        url.pathname === '/repos/owner/repo/issues' &&
        method === 'POST' &&
        !interceptedPost
      ) {
        interceptedPost = true;
        targetBody = typeof init?.body === 'string' ? init.body : '';
        const persisted = await realFetch(fetchInput, init);
        const v = (await persisted.json()) as Record<string, unknown>;
        const created = h.issues.find((i) => i.id === String(v.id));
        if (created) {
          Object.assign(created, {
            performed_via_github_app: null,
            user: { id: 707001, type: 'Bot', login: botLogin },
          });
        }
        return Response.json(
          {
            ...v,
            performed_via_github_app: null,
            user: { id: 707001, type: 'Bot', login: botLogin },
          },
          { status: 201 },
        );
      }
      return realFetch(fetchInput, init);
    });

    h.faults.hideCreated = true;
    const first = await h.request('reconcile', { ...envelope('post-201-throttle-1'), runId });
    expect(first.status).toBe(200);
    expect(interceptedPost).toBe(true);
    const target = JSON.parse(targetBody) as { title: string; body: string };
    const targetPosts = () =>
      h.calls.filter(
        (c) =>
          c.method === 'POST' &&
          c.path === '/repos/owner/repo/issues' &&
          c.body.title === target.title &&
          c.body.body === target.body,
      );
    expect(targetPosts()).toHaveLength(1);

    h.clock.advanceMs(2000);
    const retry = await h.request('reconcile', { ...envelope('post-201-throttle-2'), runId });
    expect(retry.status).toBe(200);
    expect(targetPosts()).toHaveLength(1);

    h.faults.hideCreated = false;
    botThrottled = false;
    const adopted = await h.request('reconcile', { ...envelope('post-201-throttle-adopt'), runId });
    expect(adopted.status).toBe(200);
    expect(adopted.body).toMatchObject({ runId, uncertain: 0, pending: 0, blocked: 0 });
    expect(targetPosts()).toHaveLength(1);
    expect(h.store.getSharedRun(tenant, runId)?.projectionState).toBe('confirmed');
  });
});
