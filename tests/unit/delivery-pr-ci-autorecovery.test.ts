import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubFailure, PipelineGitHubClient } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import type { SharedRepositoryIdentity } from '../../src/domain/shared';

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const headSha = 'a'.repeat(40);
const scope: SharedRepositoryIdentity = {
  installationId: '10',
  repositoryId: '20',
  owner: 'owner',
  repository: 'repo',
};
const repoPath = '/repos/owner/repo';

interface Reply {
  status: number;
  payload: Record<string, unknown>;
  headers?: Record<string, string>;
}
interface RecordedRequest {
  method: string;
  path: string;
  search: URLSearchParams;
  body: Record<string, unknown>;
  authorization: string | null;
}

afterEach(() => vi.restoreAllMocks());

function failedCheck(name = 'test', runId?: string) {
  return {
    name,
    status: 'completed',
    conclusion: 'failure',
    ...(runId
      ? { details_url: `https://github.com/owner/repo/actions/runs/${runId}/job/900` }
      : {}),
  };
}

function setup(optionalPermissions: Record<string, string> = { checks: 'read', actions: 'write' }) {
  const calls: RecordedRequest[] = [];
  let tokenCount = 0;
  const state = {
    checks: { status: 200, payload: { check_runs: [] } } as Reply,
    statuses: { status: 200, payload: { state: 'success', total_count: 0, statuses: [] } } as Reply,
    workflows: { status: 200, payload: { workflow_runs: [] } } as Reply,
    reruns: new Map<string, Reply | Reply[]>(),
  };
  const response = ({ status, payload, headers }: Reply) =>
    new Response(status === 204 ? null : JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const raw = await request.text();
    const call: RecordedRequest = {
      method: request.method,
      path: url.pathname,
      search: url.searchParams,
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      authorization: request.headers.get('authorization'),
    };
    calls.push(call);
    if (call.path === '/app')
      return response({ status: 200, payload: { id: 1, slug: 'fixture-app' } });
    if (call.path === '/app/installations/10')
      return response({
        status: 200,
        payload: {
          id: 10,
          app_id: 1,
          suspended_at: null,
          permissions: {
            issues: 'write',
            metadata: 'read',
            contents: 'write',
            pull_requests: 'write',
            statuses: 'read',
            ...optionalPermissions,
          },
        },
      });
    if (call.path === '/app/installations/10/access_tokens' && call.method === 'POST')
      return response({
        status: 201,
        payload: {
          token: `fixture-token-${++tokenCount}`,
          expires_at: '2026-07-01T13:00:00.000Z',
          permissions: call.body.permissions,
        },
      });
    if (call.path === `${repoPath}/pulls/42` && call.method === 'GET')
      return response({
        status: 200,
        payload: {
          number: 42,
          state: 'open',
          merged: false,
          mergeable: true,
          mergeable_state: 'clean',
          html_url: 'https://github.com/owner/repo/pull/42',
          head: { ref: 'postbox/run-1', sha: headSha, repo: { id: 20 } },
          base: { ref: 'main', repo: { id: 20 } },
        },
      });
    if (/\/commits\/[a-fA-F0-9]{40}\/check-runs$/.test(call.path) && call.method === 'GET')
      return response(state.checks);
    if (/\/commits\/[a-fA-F0-9]{40}\/status$/.test(call.path) && call.method === 'GET')
      return response(state.statuses);
    if (call.path === `${repoPath}/actions/runs` && call.method === 'GET')
      return response(state.workflows);
    const rerun = call.path.match(/\/actions\/runs\/(\d+)\/rerun-failed-jobs$/);
    if (rerun && call.method === 'POST') {
      const configured = state.reruns.get(rerun[1]!);
      return response(
        (Array.isArray(configured) ? configured.shift() : configured) ?? {
          status: 201,
          payload: {},
        },
      );
    }
    if (call.path === `${repoPath}/pulls/42/merge` && call.method === 'PUT')
      return response({ status: 200, payload: { merged: true, sha: 'b'.repeat(40) } });
    throw new Error(`Unexpected mock request: ${call.method} ${call.path}`);
  });
  const client = new PipelineGitHubClient(
    { baseUrl: 'https://github.example.test', appId: '1', appSlug: 'fixture-app', privateKey },
    new FakeClock(new Date('2026-07-01T12:00:00.000Z')),
  );
  const rerunCalls = () => calls.filter((call) => call.path.endsWith('/rerun-failed-jobs'));
  const fallbackCalls = () => calls.filter((call) => call.path === `${repoPath}/actions/runs`);
  return { client, calls, state, fetch, rerunCalls, fallbackCalls };
}

describe('delivery PR CI check ordering', () => {
  it.each(['queued', 'in_progress', 'waiting'])(
    'reports checks_pending when a failed check precedes a %s sibling',
    async (status) => {
      const { client, state, calls } = setup();
      state.checks.payload.check_runs = [
        failedCheck('fast failure'),
        { name: 'slow sibling', status, conclusion: null },
      ];
      const authorize = vi.fn();
      await expect(
        client.mergePullRequestIfReady(
          scope,
          { prNumber: 42, expectedHeadSha: headSha },
          authorize,
        ),
      ).resolves.toEqual({ merged: false, reason: 'checks_pending' });
      expect(authorize).not.toHaveBeenCalled();
      expect(calls.some((call) => call.path.endsWith('/merge'))).toBe(false);
    },
  );

  it('reports checks_failed once every sibling is complete', async () => {
    const { client, state } = setup();
    state.checks.payload.check_runs = [
      failedCheck(),
      { name: 'passed', status: 'completed', conclusion: 'success' },
      { name: 'skipped', status: 'completed', conclusion: 'skipped' },
    ];
    await expect(
      client.mergePullRequestIfReady(scope, { prNumber: 42, expectedHeadSha: headSha }),
    ).resolves.toEqual({ merged: false, reason: 'checks_failed' });
  });
});

describe('PipelineGitHubClient.rerunFailedCheckRuns', () => {
  it.each(['', 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(64), 'g'.repeat(40), `${headSha}\n`])(
    'rejects invalid head SHA %j before authentication or requests',
    async (invalidSha) => {
      const { client, fetch } = setup();
      const authorize = vi.fn();
      await expect(
        client.rerunFailedCheckRuns(scope, { headSha: invalidSha }, authorize),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(fetch).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
    },
  );

  it('accepts a 40-character mixed-case hexadecimal SHA for both CI reads', async () => {
    const { client, calls } = setup();
    const mixedCaseSha = 'aB09'.repeat(10);
    await client.rerunFailedCheckRuns(scope, { headSha: mixedCaseSha, rerun: false });
    expect(calls.map((call) => call.path)).toEqual(
      expect.arrayContaining([
        `${repoPath}/commits/${mixedCaseSha}/check-runs`,
        `${repoPath}/commits/${mixedCaseSha}/status`,
      ]),
    );
  });

  it('summarizes failed completed checks and failure/error statuses with bounded normalized names', async () => {
    const { client, state } = setup();
    state.checks.payload.check_runs = [
      failedCheck('  lint\n linux\t '),
      { ...failedCheck('test'), conclusion: 'timed_out' },
      { ...failedCheck('cancel'), conclusion: 'cancelled' },
      { ...failedCheck('approval'), conclusion: 'action_required' },
      { ...failedCheck('startup'), conclusion: 'startup_failure' },
      failedCheck('x'.repeat(250)),
      { status: 'completed', conclusion: 'failure' },
      { name: 'running', status: 'in_progress', conclusion: 'failure' },
      { name: 'passed', status: 'completed', conclusion: 'success' },
      { name: 'neutral', status: 'completed', conclusion: 'neutral' },
      { name: 'skipped', status: 'completed', conclusion: 'skipped' },
    ];
    state.statuses.payload.statuses = [
      { context: '  external\n build ', state: 'failure' },
      { context: '\t', state: 'error' },
      { context: 'waiting', state: 'pending' },
      { context: 'passed', state: 'success' },
    ];
    await expect(client.rerunFailedCheckRuns(scope, { headSha, rerun: false })).resolves.toEqual({
      rerunTriggered: false,
      workflowRunIds: [],
      failedChecks: [
        'lint linux: failure',
        'test: timed_out',
        'cancel: cancelled',
        'approval: action_required',
        'startup: startup_failure',
        `${'x'.repeat(200)}: failure`,
        'check: failure',
        'external build: failure',
        'status: error',
      ],
    });
  });

  it('caps summaries at ten while discovering workflow IDs beyond that limit', async () => {
    const { client, state, rerunCalls } = setup();
    state.checks.payload.check_runs = Array.from({ length: 12 }, (_, index) =>
      failedCheck(`job ${index}`, index === 11 ? '777' : undefined),
    );
    state.statuses.payload.statuses = [{ context: 'external', state: 'failure' }];
    expect(await client.rerunFailedCheckRuns(scope, { headSha })).toEqual({
      rerunTriggered: true,
      workflowRunIds: ['777'],
      failedChecks: Array.from({ length: 10 }, (_, index) => `job ${index}: failure`),
    });
    expect(rerunCalls()).toHaveLength(1);
  });

  it('extracts and deduplicates failed workflow IDs, authorizing each rerun by default', async () => {
    const { client, state, rerunCalls, fallbackCalls } = setup();
    state.checks.payload.check_runs = [
      failedCheck('linux', '101'),
      failedCheck('mac', '101'),
      { ...failedCheck('windows'), details_url: 'https://github.com/owner/repo/actions/runs/202' },
      { ...failedCheck('passed', '303'), conclusion: 'success' },
      { ...failedCheck('running', '404'), status: 'in_progress' },
    ];
    const authorizedBeforePosts: number[] = [];
    const authorize = vi.fn(() => authorizedBeforePosts.push(rerunCalls().length));
    const result = await client.rerunFailedCheckRuns(scope, { headSha }, authorize);
    expect(result.workflowRunIds).toEqual(['101', '202']);
    expect(result.rerunTriggered).toBe(true);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(authorizedBeforePosts).toEqual([0, 1]);
    expect(rerunCalls().map((call) => [call.method, call.path])).toEqual([
      ['POST', `${repoPath}/actions/runs/101/rerun-failed-jobs`],
      ['POST', `${repoPath}/actions/runs/202/rerun-failed-jobs`],
    ]);
    expect(fallbackCalls()).toHaveLength(0);
  });

  it.each([
    undefined,
    'https://ci.example.test/jobs/101',
    'https://github.com/owner/repo/actions/runs/101suffix',
    'https://github.com/owner/repo/actions/runs/101?attempt=2',
  ])('falls back to SHA-filtered workflow discovery for details URL %j', async (detailsUrl) => {
    const { client, state, fallbackCalls, rerunCalls } = setup();
    state.checks.payload.check_runs = [{ ...failedCheck(), details_url: detailsUrl }];
    state.workflows.payload.workflow_runs = [
      { id: 501, status: 'completed', conclusion: 'failure', head_sha: headSha },
      { id: 501, status: 'completed', conclusion: 'failure', head_sha: headSha },
      { id: '502', status: 'completed', conclusion: 'timed_out', head_sha: headSha },
      { id: 503, status: 'completed', conclusion: 'success', head_sha: headSha },
      { id: 504, status: 'in_progress', conclusion: 'failure', head_sha: headSha },
      { id: 505, status: 'completed', conclusion: 'neutral', head_sha: headSha },
      { id: 506, status: 'completed', conclusion: 'failure', head_sha: 'b'.repeat(40) },
    ];
    const result = await client.rerunFailedCheckRuns(scope, { headSha });
    expect(result.workflowRunIds).toEqual(['501', '502']);
    expect(result.rerunTriggered).toBe(true);
    expect(fallbackCalls()).toHaveLength(1);
    expect(Object.fromEntries(fallbackCalls()[0]!.search)).toEqual({
      head_sha: headSha,
      per_page: '20',
    });
    expect(rerunCalls()).toHaveLength(2);
  });

  it.each([false, true])(
    'returns diagnostics without mutations (fallback=%s)',
    async (fallback) => {
      const { client, state, calls, rerunCalls, fallbackCalls } = setup();
      state.checks.payload.check_runs = [failedCheck('lint', fallback ? undefined : '601')];
      state.statuses.payload.statuses = [{ context: 'external', state: 'error' }];
      state.workflows.payload.workflow_runs = [
        { id: 601, status: 'completed', conclusion: 'failure', head_sha: headSha },
      ];
      const authorize = vi.fn();
      await expect(
        client.rerunFailedCheckRuns(scope, { headSha, rerun: false }, authorize),
      ).resolves.toEqual({
        rerunTriggered: false,
        workflowRunIds: ['601'],
        failedChecks: ['lint: failure', 'external: error'],
      });
      expect(authorize).not.toHaveBeenCalled();
      expect(rerunCalls()).toHaveLength(0);
      expect(fallbackCalls()).toHaveLength(fallback ? 1 : 0);
      expect(calls.filter((call) => call.method === 'POST').map((call) => call.path)).toEqual([
        '/app/installations/10/access_tokens',
      ]);
    },
  );

  it.each([403, 404, 422])(
    'skips non-rerunable workflow responses with HTTP %i',
    async (status) => {
      const { client, state, rerunCalls } = setup();
      state.checks.payload.check_runs = [failedCheck('test', '701')];
      state.reruns.set('701', { status, payload: {} });
      await expect(client.rerunFailedCheckRuns(scope, { headSha })).resolves.toEqual({
        rerunTriggered: false,
        workflowRunIds: ['701'],
        failedChecks: ['test: failure'],
      });
      expect(rerunCalls()).toHaveLength(1);
    },
  );

  it('continues past non-rerunable workflows and reports any successful POST', async () => {
    const { client, state, rerunCalls } = setup();
    state.checks.payload.check_runs = ['801', '802', '803', '804'].map((id) =>
      failedCheck(`job ${id}`, id),
    );
    state.reruns.set('801', { status: 403, payload: {} });
    state.reruns.set('802', { status: 204, payload: {} });
    state.reruns.set('803', { status: 404, payload: {} });
    state.reruns.set('804', { status: 422, payload: {} });
    const result = await client.rerunFailedCheckRuns(scope, { headSha, rerun: true });
    expect(result.rerunTriggered).toBe(true);
    expect(result.workflowRunIds).toEqual(['801', '802', '803', '804']);
    expect(rerunCalls()).toHaveLength(4);
  });

  it('stops before the next POST when mutation authorization is revoked', async () => {
    const { client, state, rerunCalls } = setup();
    state.checks.payload.check_runs = [failedCheck('one', '901'), failedCheck('two', '902')];
    const denied = new Error('authorization revoked');
    const authorize = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw denied;
      });
    await expect(client.rerunFailedCheckRuns(scope, { headSha }, authorize)).rejects.toBe(denied);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(rerunCalls().map((call) => call.path)).toEqual([
      `${repoPath}/actions/runs/901/rerun-failed-jobs`,
    ]);
  });

  it.each([false, true])(
    'retains successful reruns after a cached token expires (fallback=%s)',
    async (fallback) => {
      const { client, state, rerunCalls } = setup();
      state.checks.payload.check_runs = [
        failedCheck('one', fallback ? undefined : '911'),
        failedCheck('two', fallback ? undefined : '912'),
      ];
      state.workflows.payload.workflow_runs = [
        { id: 911, status: 'completed', conclusion: 'failure', head_sha: headSha },
        { id: 912, status: 'completed', conclusion: 'failure', head_sha: headSha },
      ];
      await client.rerunFailedCheckRuns(scope, { headSha, rerun: false });
      state.reruns.set('911', { status: 204, payload: {} });
      state.reruns.set('912', [
        { status: 401, payload: {} },
        { status: 422, payload: {} },
      ]);
      const authorize = vi.fn();
      const result = await client.rerunFailedCheckRuns(scope, { headSha }, authorize);
      expect(result).toEqual({
        rerunTriggered: true,
        workflowRunIds: ['911', '912'],
        failedChecks: ['one: failure', 'two: failure'],
      });
      expect(rerunCalls().map((call) => [call.path, call.authorization])).toEqual([
        [`${repoPath}/actions/runs/911/rerun-failed-jobs`, 'Bearer fixture-token-1'],
        [`${repoPath}/actions/runs/912/rerun-failed-jobs`, 'Bearer fixture-token-1'],
        [`${repoPath}/actions/runs/912/rerun-failed-jobs`, 'Bearer fixture-token-2'],
      ]);
      expect(authorize).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    ['checks', 403],
    ['checks', 404],
    ['statuses', 403],
    ['statuses', 404],
    ['workflows', 403],
    ['workflows', 404],
  ] as const)('tolerates unavailable %s reads with HTTP %i', async (source, status) => {
    const { client, state, rerunCalls } = setup();
    state[source].status = status;
    state[source].payload = { message: 'Unavailable' };
    await expect(client.rerunFailedCheckRuns(scope, { headSha })).resolves.toEqual({
      rerunTriggered: false,
      workflowRunIds: [],
      failedChecks: [],
    });
    expect(rerunCalls()).toHaveLength(0);
  });

  it.each(['checks', 'statuses', 'workflows', 'rerun'] as const)(
    'propagates rate-limited 403 responses from %s',
    async (source) => {
      const { client, state } = setup();
      const limited: Reply = {
        status: 403,
        payload: { message: 'API rate limit exceeded' },
        headers: { 'x-ratelimit-remaining': '0' },
      };
      if (source === 'rerun') {
        state.checks.payload.check_runs = [failedCheck('test', '1001')];
        state.reruns.set('1001', limited);
      } else state[source] = limited;
      await expect(client.rerunFailedCheckRuns(scope, { headSha })).rejects.toSatisfy(
        (error: unknown) => error instanceof GitHubFailure && error.code === 'RATE_LIMITED',
      );
    },
  );

  it.each(['checks', 'statuses', 'workflows', 'rerun'] as const)(
    'propagates unexpected server failures from %s',
    async (source) => {
      const { client, state } = setup();
      const unavailable: Reply = { status: 500, payload: {} };
      if (source === 'rerun') {
        state.checks.payload.check_runs = [failedCheck('test', '1002')];
        state.reruns.set('1002', unavailable);
      } else state[source] = unavailable;
      await expect(client.rerunFailedCheckRuns(scope, { headSha })).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE',
      });
    },
  );

  it.each([
    [
      { checks: 'read', actions: 'write' },
      { checks: 'read', actions: 'write' },
    ],
    [
      { checks: 'write', actions: 'read' },
      { checks: 'read', actions: 'read' },
    ],
    [{}, {}],
  ])('requests only installed CI token permissions: %j', async (installed, expected) => {
    const { client, calls } = setup(installed);
    await client.rerunFailedCheckRuns(scope, { headSha, rerun: false });
    const permissions = calls.find((call) => call.path.endsWith('/access_tokens'))!.body
      .permissions as Record<string, string>;
    expect(permissions).toEqual({
      issues: 'write',
      metadata: 'read',
      contents: 'write',
      pull_requests: 'write',
      statuses: 'read',
      ...expected,
    });
  });
});
