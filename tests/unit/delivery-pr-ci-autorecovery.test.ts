import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHubFailure, PipelineGitHubClient } from '../../src/adapters/github';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import type {
  SharedAssignmentRecord,
  SharedCredential,
  SharedGitHubAdapter,
  SharedGitHubExtendedApi,
  SharedRepositoryIdentity,
  SharedRunRecord,
  SharedScopeRecord,
} from '../../src/domain/shared';
import type { CrewRun, Task } from '../../src/domain/types';
import type { SharedReconcileContext } from '../../src/services/shared/shared-context';
import {
  SharedDelivery,
  type SharedDeliveryCollaborators,
} from '../../src/services/shared/shared-delivery';
import { MemoryStore } from '../../src/store/memory';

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

const stores: MemoryStore[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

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
  it.each([
    ['failure', 'queued'],
    ['failure', 'in_progress'],
    ['failure', 'waiting'],
    ['error', 'queued'],
    ['error', 'in_progress'],
    ['error', 'waiting'],
  ])('defers a %s commit status while a check-run is %s', async (combinedState, checkStatus) => {
    const { client, state, calls } = setup();
    state.statuses.payload = {
      state: combinedState,
      total_count: 1,
      statuses: [{ context: 'external build', state: combinedState }],
    };
    state.checks.payload.check_runs = [
      failedCheck('fast failure'),
      { name: 'slow sibling', status: checkStatus, conclusion: null },
    ];
    const authorize = vi.fn();

    await expect(
      client.mergePullRequestIfReady(scope, { prNumber: 42, expectedHeadSha: headSha }, authorize),
    ).resolves.toEqual({ merged: false, reason: 'checks_pending' });

    expect(calls.some((call) => call.path === `${repoPath}/commits/${headSha}/check-runs`)).toBe(
      true,
    );
    expect(authorize).not.toHaveBeenCalled();
    expect(calls.some((call) => call.path.endsWith('/merge'))).toBe(false);
  });

  it.each([
    ['failure', true],
    ['failure', false],
    ['error', true],
    ['error', false],
  ] as const)(
    'retains a %s commit-status failure when no check-run is pending (completed checks=%s)',
    async (combinedState, hasChecks) => {
      const { client, state, calls } = setup();
      state.statuses.payload = { state: combinedState, total_count: 1 };
      state.checks.payload.check_runs = hasChecks
        ? [{ name: 'passed', status: 'completed', conclusion: 'success' }]
        : [];

      await expect(
        client.mergePullRequestIfReady(scope, { prNumber: 42, expectedHeadSha: headSha }),
      ).resolves.toEqual({ merged: false, reason: 'checks_failed' });

      expect(calls.some((call) => call.path === `${repoPath}/commits/${headSha}/check-runs`)).toBe(
        true,
      );
      expect(calls.some((call) => call.path.endsWith('/merge'))).toBe(false);
    },
  );

  it.each([403, 404])(
    'retains a failed commit status when check-run reads are unavailable with HTTP %i',
    async (status) => {
      const { client, state, calls } = setup();
      state.statuses.payload = { state: 'failure', total_count: 1 };
      state.checks = { status, payload: {} };

      await expect(
        client.mergePullRequestIfReady(scope, { prNumber: 42, expectedHeadSha: headSha }),
      ).resolves.toEqual({ merged: false, reason: 'checks_failed' });

      expect(calls.some((call) => call.path.endsWith('/merge'))).toBe(false);
    },
  );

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

function deliveryFixture() {
  const store = new MemoryStore();
  stores.push(store);
  const clock = new FakeClock(new Date('2026-07-01T12:00:00.000Z'));
  const now = clock.now().toISOString();
  const tenantId = 'shared:delivery-ci';
  const runId = 'run-1';
  const scopeRecord: SharedScopeRecord = {
    ...scope,
    tenantId,
    scopeId: 'scope-1',
    integrationId: 'github-app:1',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool-1'],
    plannerPoolIds: ['pool-1'],
    requiredChecks: ['test'],
    maxConcurrent: 3,
    enabled: true,
    acceptedDesignReceiptId: 'design-1',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  const credential: SharedCredential = {
    id: 'operator-1',
    audience: 'shared-v1',
    tokenHash: 'operator-hash',
    userId: 'operator-1',
    poolId: null,
    scopeIds: [scopeRecord.scopeId],
    permissions: ['operator', 'reconcile'],
    repositories: [scope],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 3,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const run: CrewRun = {
    id: runId,
    tenantId,
    brief: 'Deliver the integration',
    workingContext: { repoPath: '/fixture', isolation: 'worktree' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
    state: 'done',
    summary: null,
    createdAt: now,
    updatedAt: now,
  };
  const task: Task = {
    id: 'integration-task',
    tenantId,
    crewRunId: runId,
    description: 'Integrate and verify the delivery',
    dependsOn: [],
    state: 'completed',
    claimedBy: 'worker-1',
    attempt: 2,
    createdAt: now,
    updatedAt: now,
  };
  const assignment = (patch: Partial<SharedAssignmentRecord> = {}): SharedAssignmentRecord => ({
    assignmentId: 'producer-1',
    kind: 'work',
    runId,
    scopeId: scopeRecord.scopeId,
    taskId: task.id,
    attempt: task.attempt,
    credentialId: 'contributor-1',
    userId: 'worker-user',
    poolId: 'pool-1',
    hostId: 'host-1',
    agentId: 'agent-1',
    sessionId: 'session-1',
    generation: 1,
    memberId: 'worker-1',
    workspaceId: 'workspace-1',
    tokenHash: 'assignment-hash',
    processInstanceId: 'process-1',
    leaseRevision: 0,
    renewSequence: 0,
    progressSequence: 0,
    progressDigest: null,
    leaseExpiresAt: now,
    renewBy: now,
    noProgressDeadlineAt: now,
    continuousDeadlineAt: now,
    state: 'completed',
    requiredChecks: ['test'],
    createdAt: now,
    updatedAt: now,
    invitationMessageId: 'invitation-1',
    ...patch,
  });
  const metadata: SharedRunRecord = {
    tenantId,
    runId,
    scopeId: scopeRecord.scopeId,
    parentIssueId: '100',
    planningAttempt: 0,
    planningState: 'complete',
    projectionState: 'confirmed',
    projection: { parentIssueNumber: 10, tasks: {}, intents: [] },
    taskLabels: {
      [task.id]: {
        key: 'integration',
        title: task.description,
        capabilities: [],
        reviewCapabilities: [],
        integration: true,
      },
    },
    stage: 'delivered',
    waitReason: 'none',
    qaStage: 'off',
    deliveryPr: {
      runId,
      prNumber: 42,
      prUrl: 'https://github.com/owner/repo/pull/42',
      headBranch: `postbox/run-${runId}`,
      headSha,
      baseBranch: 'main',
      updatedAt: now,
    },
    coordination: {
      coordinatorActorId: 'coordinator-1',
      invitations: [],
      assignments: [assignment()],
      outcomes: [
        {
          taskId: task.id,
          attempt: task.attempt,
          assignmentId: 'producer-1',
          outcome: 'completed',
          evidenceDigest: 'evidence-1',
          checks: [],
          checksDigest: 'checks-1',
          artifacts: [],
          completedAt: now,
        },
      ],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 0,
    },
    memberIdentities: [],
  };
  store.insertCrewRun(run);
  store.insertTask(task);
  store.putSharedRun(metadata);
  const read = () => store.getSharedRun(tenantId, runId)!;
  const change = (update: (current: SharedRunRecord) => void) => {
    const current = read();
    update(current);
    store.putSharedRun(current);
  };
  const authorize = vi.fn((): SharedReconcileContext => {
    const current = read();
    return {
      scope: scopeRecord,
      metadata: current,
      coordination: current.coordination!,
      run: store.getCrewRun(tenantId, runId)!,
      credential,
    };
  });
  const mergePullRequestIfReady = vi.fn<
    NonNullable<SharedGitHubExtendedApi['mergePullRequestIfReady']>
  >(async () => ({ merged: false, reason: 'checks_failed' }));
  const rerunFailedCheckRuns = vi.fn<NonNullable<SharedGitHubExtendedApi['rerunFailedCheckRuns']>>(
    async (_scope, input, authorizeWrite) => {
      if (input.rerun !== false) authorizeWrite?.();
      return {
        rerunTriggered: input.rerun !== false,
        workflowRunIds: ['701'],
        failedChecks: ['test: failure', 'lint: failure'],
      };
    },
  );
  const getPullRequestStatus = vi.fn<NonNullable<SharedGitHubExtendedApi['getPullRequestStatus']>>(
    async () => ({
      number: 42,
      url: metadata.deliveryPr!.prUrl,
      headBranch: metadata.deliveryPr!.headBranch,
      headSha,
      baseBranch: 'main',
      state: 'open',
      merged: false,
    }),
  );
  const github = {
    mergePullRequestIfReady,
    rerunFailedCheckRuns,
    getPullRequestStatus,
  } as unknown as SharedGitHubAdapter;
  const refreshReady = vi.fn<NonNullable<SharedDeliveryCollaborators['refreshReady']>>();
  const supersedePriorQaVerificationJobsInTx = vi.fn(() => false);
  const notifyTelemetryInvalidated = vi.fn();
  const notify = vi.fn();
  const collaborators: SharedDeliveryCollaborators = {
    github: () => github,
    accepted: (_metadata, _scope, candidate) => candidate.state === 'completed',
    held: (candidate) => candidate.state === 'active' || candidate.state === 'suspect',
    outcomeFor: (current, candidate) =>
      current.coordination?.outcomes.find(
        (outcome) => outcome.taskId === candidate.id && outcome.attempt === candidate.attempt,
      ),
    decisionsDigest: () => [],
    effectiveQaStage: (current) => current.qaStage ?? 'off',
    supersedePriorQaVerificationJobsInTx,
    resolveAuthoritativeStageSnapshot: async () => {
      throw new Error('No external verification policy in this fixture');
    },
    publishInvitation: vi.fn(),
    satisfyDownstreamCrossCrewDependenciesInTx: vi.fn(() => false),
    refreshReady,
    notifyTelemetryInvalidated,
    notify,
  };
  const delivery = new SharedDelivery(
    store,
    clock,
    { github, autoMergePullRequests: true },
    tenantId,
    collaborators,
  );
  return {
    store,
    clock,
    tenantId,
    runId,
    task,
    scope: scopeRecord,
    credential,
    assignment,
    read,
    change,
    authorize,
    github,
    mergePullRequestIfReady,
    rerunFailedCheckRuns,
    getPullRequestStatus,
    refreshReady,
    supersedePriorQaVerificationJobsInTx,
    notifyTelemetryInvalidated,
    notify,
    delivery,
    reconcile: () => delivery.reconcileDeliveryPullRequest(authorize, 'ci-reconcile'),
  };
}

describe('SharedDelivery preparation recovery', () => {
  function preparedFixture(revisedHead = headSha) {
    const f = deliveryFixture();
    const now = f.clock.now().toISOString();
    f.change((current) => {
      current.gitPreparations = [
        {
          dependencyId: 'dependency',
          satisfiedSha: 'b'.repeat(40),
          expectedIntegrationSha: headSha,
          preparedSha: revisedHead,
          state: 'confirmed',
          recoveryTaskId: f.task.id,
          updatedAt: now,
        },
      ];
    });
    f.store.upsertRunGitState({
      tenantId: f.tenantId,
      crewRunId: f.runId,
      baseBranch: 'main',
      baseSha: '0'.repeat(40),
      integrationBranch: f.read().deliveryPr!.headBranch,
      integrationSha: revisedHead,
      updatedAt: now,
    });
    const publish = () =>
      f.store.upsertTaskAttemptGit({
        tenantId: f.tenantId,
        crewRunId: f.runId,
        taskId: f.task.id,
        attempt: f.task.attempt,
        baseSha: '0'.repeat(40),
        reviewedSha: revisedHead,
        integratedSha: revisedHead,
        rescueRef: null,
        updatedAt: now,
      });
    return { ...f, publish };
  }

  it('requires accepted and published repair work before auto-merge and rechecks at the write boundary', async () => {
    const f = preparedFixture();
    f.store.updateTask({ ...f.task, state: 'ready' });
    await f.reconcile();
    expect(f.mergePullRequestIfReady).not.toHaveBeenCalled();
    f.store.updateTask({ ...f.task, state: 'completed' });
    await f.reconcile();
    expect(f.mergePullRequestIfReady).not.toHaveBeenCalled();
    f.publish();
    f.mergePullRequestIfReady.mockImplementation(async (_scope, _input, authorizeWrite) => {
      authorizeWrite?.();
      return { merged: false, reason: 'checks_pending' };
    });
    await f.reconcile();
    expect(f.mergePullRequestIfReady).toHaveBeenCalledOnce();
    f.mergePullRequestIfReady.mockImplementation(async (_scope, _input, authorizeWrite) => {
      f.store.updateTask({ ...f.task, state: 'ready' });
      authorizeWrite?.();
      throw new Error('must not merge after repair authority changes');
    });
    await expect(f.reconcile()).rejects.toMatchObject({ code: 'DEPENDENCY_BLOCKED' });
    expect(f.read().deliveryPr?.mergedAt).toBeUndefined();
  });

  it.each([true, false])(
    'retains the original PR across repeated QA and exact readback (repair task: %s)',
    async (repairTask) => {
      const revisedHead = 'c'.repeat(40);
      const revisedTree = 'd'.repeat(40);
      const f = preparedFixture(revisedHead);
      const original = f.read().deliveryPr!;
      f.publish();
      f.change((current) => {
        if (!repairTask) delete current.gitPreparations![0]!.recoveryTaskId;
        current.qaStage = 'required';
        current.qaState = 'passed';
        current.qaAttempt = 0;
        current.reviewedIntegrationSha = headSha;
        current.reviewedIntegrationTreeSha = 'e'.repeat(40);
      });
      f.getPullRequestStatus.mockResolvedValue({
        number: 42,
        url: original.prUrl,
        headBranch: original.headBranch,
        headSha: revisedHead,
        baseBranch: 'main',
        state: 'open',
        merged: false,
      });
      await f.reconcile();
      expect(f.mergePullRequestIfReady).not.toHaveBeenCalled();
      expect(f.read()).toMatchObject({
        preparationDeliveryPr: original,
        qaState: 'idle',
        qaAttempt: 1,
      });
      expect(f.read().deliveryPr).toBeUndefined();
      expect(f.store.getCrewRun(f.tenantId, f.runId)?.state).toBe('executing');
      f.github.getIntegrationRevision = vi.fn(async () => ({
        headSha: revisedHead,
        treeSha: revisedTree,
      }));
      f.github.getIssue = vi.fn(async () => ({
        id: '100',
        number: 10,
        title: 'Deliver the integration',
        body: '',
        labels: ['crew'],
        state: 'open',
        pullRequest: false,
        appCreator: true,
      }));
      const list = vi.fn<NonNullable<SharedGitHubExtendedApi['listPullRequests']>>(async () => []);
      const upsert = vi.fn<NonNullable<SharedGitHubExtendedApi['upsertPullRequest']>>(
        async (_scope, input, authorizeWrite) => {
          authorizeWrite?.();
          return {
            number: input.number!,
            url: original.prUrl,
            headBranch: input.headBranch,
            headSha: input.headSha,
            baseBranch: input.baseBranch,
          };
        },
      );
      f.github.listPullRequests = list;
      f.github.upsertPullRequest = upsert;
      await f.delivery.advanceDelivery(f.authorize, 'repeat-qa', 'reconcile');
      expect(f.read()).toMatchObject({
        qaState: 'in_qa',
        reviewedIntegrationSha: revisedHead,
        preparationDeliveryPr: original,
      });
      expect(upsert).not.toHaveBeenCalled();
      f.change((current) => {
        current.qaState = 'passed';
        current.qaReports = [
          {
            runId: f.runId,
            attempt: 1,
            verdict: 'QA_PASS',
            reviewedIntegrationSha: revisedHead,
            criteriaChecks: [{ criterion: 'Repair works', passed: true }],
            commandEvidence: [{ command: 'npm test', exitCode: 0 }],
            findings: [],
          },
        ];
      });
      await expect(
        f.delivery.advanceDelivery(f.authorize, 'missing-original-pr', 'reconcile'),
      ).rejects.toMatchObject({ code: 'UNCERTAIN' });
      expect(upsert).not.toHaveBeenCalled();
      list.mockResolvedValue([
        {
          number: 99,
          url: original.prUrl,
          headBranch: original.headBranch,
          headSha: revisedHead,
          baseBranch: 'main',
        },
      ]);
      await expect(
        f.delivery.advanceDelivery(f.authorize, 'wrong-original-pr', 'reconcile'),
      ).rejects.toMatchObject({ code: 'UNCERTAIN' });
      expect(upsert).not.toHaveBeenCalled();
      list.mockResolvedValue([
        {
          number: 42,
          url: original.prUrl,
          headBranch: original.headBranch,
          headSha: revisedHead,
          baseBranch: 'main',
        },
      ]);
      await f.delivery.advanceDelivery(f.authorize, 'repeat-delivery', 'reconcile');
      expect(upsert).toHaveBeenCalledOnce();
      expect(upsert.mock.calls[0]![1]).toMatchObject({ number: 42, headSha: revisedHead });
      expect(f.read().preparationDeliveryPr).toBeUndefined();
      expect(f.read().deliveryPr).toMatchObject({ prNumber: 42, headSha: revisedHead });
      expect(f.store.getCrewRun(f.tenantId, f.runId)?.state).toBe('done');
    },
  );

  it.each(['merged', 'closed'] as const)(
    'records external %s state without reopening preparation delivery',
    async (state) => {
      const f = preparedFixture('c'.repeat(40));
      f.publish();
      const original = f.read().deliveryPr!;
      f.getPullRequestStatus.mockResolvedValue({
        number: 42,
        url: original.prUrl,
        headBranch: original.headBranch,
        headSha: 'c'.repeat(40),
        baseBranch: 'main',
        state: 'closed',
        merged: state === 'merged',
        ...(state === 'merged' ? { mergeCommitSha: 'd'.repeat(40) } : {}),
      });
      await f.reconcile();
      expect(f.read().deliveryPr?.[state === 'merged' ? 'mergedAt' : 'closedAt']).toBeDefined();
      expect(f.read().preparationDeliveryPr).toBeUndefined();
      expect(f.store.getCrewRun(f.tenantId, f.runId)?.state).toBe('done');
    },
  );

  it.each(['merged', 'closed'] as const)(
    'observes an externally %s retained PR before another QA or projection attempt',
    async (state) => {
      const f = preparedFixture('c'.repeat(40));
      f.publish();
      const original = f.read().deliveryPr!;
      f.change((current) => {
        current.preparationDeliveryPr = current.deliveryPr;
        delete current.deliveryPr;
        current.qaState = 'in_qa';
      });
      f.getPullRequestStatus.mockResolvedValue({
        number: 42,
        url: original.prUrl,
        headBranch: original.headBranch,
        headSha: 'c'.repeat(40),
        baseBranch: 'main',
        state: 'closed',
        merged: state === 'merged',
        ...(state === 'merged' ? { mergeCommitSha: 'd'.repeat(40) } : {}),
      });
      await f.delivery.advanceDelivery(f.authorize, 'retained-terminal', 'reconcile');
      expect(f.read().deliveryPr?.[state === 'merged' ? 'mergedAt' : 'closedAt']).toBeDefined();
      expect(f.read().preparationDeliveryPr).toBeUndefined();
      expect(f.mergePullRequestIfReady).not.toHaveBeenCalled();
    },
  );
});

describe('SharedDelivery CI autorecovery', () => {
  it('records the first rerun for the PR head and preserves the exact public projection', async () => {
    const f = deliveryFixture();
    const original = f.read().deliveryPr!;
    f.change((current) => {
      current.deliveryPr!.ciRerunHeadSha = 'b'.repeat(40);
      current.deliveryPr!.ciRerunCount = 2;
    });
    f.clock.advanceMs(1000);
    await f.reconcile();
    const pr = f.read().deliveryPr!;
    expect(pr).toEqual({
      ...original,
      ciRerunHeadSha: headSha,
      ciRerunCount: 3,
      updatedAt: f.clock.now().toISOString(),
    });
    expect(f.rerunFailedCheckRuns).toHaveBeenCalledOnce();
    expect(f.rerunFailedCheckRuns.mock.calls[0]![1]).toEqual({ headSha, rerun: true });
    expect(f.read().deliveryCiReworkCount).toBeUndefined();
    expect(f.store.getTask(f.tenantId, f.task.id)).toEqual(f.task);
    expect(f.refreshReady).not.toHaveBeenCalled();
    expect(
      f.delivery.deliveryPrView({ ...pr, mergedAt: 'later', mergeCommitSha: 'merge' }),
    ).toEqual({
      ...original,
      updatedAt: f.clock.now().toISOString(),
    });
  });

  it('waits for pending rerun checks without consuming another rerun or recovery attempt', async () => {
    const f = deliveryFixture();
    await f.reconcile();
    const before = f.read();
    f.mergePullRequestIfReady.mockResolvedValue({ merged: false, reason: 'checks_pending' });
    f.clock.advanceMs(1000);
    await f.reconcile();
    expect(f.read()).toEqual(before);
    expect(f.rerunFailedCheckRuns).toHaveBeenCalledOnce();
    expect(f.refreshReady).not.toHaveBeenCalled();
    expect(f.store.getCrewRun(f.tenantId, f.runId)!.state).toBe('done');
  });

  it.each([false, true])(
    'waits for pending check-runs despite failed commit statuses (rerun already tracked=%s)',
    async (tracked) => {
      const { client, state, rerunCalls } = setup();
      const f = deliveryFixture();
      f.github.mergePullRequestIfReady = client.mergePullRequestIfReady.bind(client);
      const rerun = vi.fn(client.rerunFailedCheckRuns.bind(client));
      f.github.rerunFailedCheckRuns = rerun;
      state.statuses.payload = {
        state: 'failure',
        total_count: 1,
        statuses: [{ context: 'external build', state: 'failure' }],
      };
      state.checks.payload.check_runs = [
        failedCheck('fast failure', '701'),
        { name: 'slow sibling', status: 'in_progress', conclusion: null },
      ];
      if (tracked)
        f.change((current) => {
          current.deliveryPr!.ciRerunHeadSha = headSha;
          current.deliveryPr!.ciRerunCount = 1;
        });
      const before = f.read();
      const runBefore = f.store.getCrewRun(f.tenantId, f.runId);
      f.clock.advanceMs(1000);

      await f.reconcile();

      expect(f.read()).toEqual(before);
      expect(f.store.getCrewRun(f.tenantId, f.runId)).toEqual(runBefore);
      expect(f.store.getTask(f.tenantId, f.task.id)).toEqual(f.task);
      expect(rerun).not.toHaveBeenCalled();
      expect(rerunCalls()).toHaveLength(0);
      expect(f.refreshReady).not.toHaveBeenCalled();

      state.checks.payload.check_runs = [
        failedCheck('fast failure', '701'),
        { name: 'slow sibling', status: 'completed', conclusion: 'success' },
      ];
      await f.reconcile();

      expect(rerun.mock.calls.map((call) => call[1])).toEqual([{ headSha, rerun: !tracked }]);
      expect(rerunCalls()).toHaveLength(tracked ? 0 : 1);
      if (tracked) {
        expect(f.read().deliveryPr).toBeUndefined();
        expect(f.read().deliveryCiReworkCount).toBe(1);
        expect(f.refreshReady).toHaveBeenCalledOnce();
      } else {
        expect(f.read().deliveryPr).toMatchObject({ ciRerunHeadSha: headSha, ciRerunCount: 1 });
        expect(f.read().deliveryCiReworkCount).toBeUndefined();
        expect(f.refreshReady).not.toHaveBeenCalled();
      }
    },
  );

  it.each([500, 403])(
    'tracks a successful rerun when a later workflow returns HTTP %i',
    async (status) => {
      const { client, state, rerunCalls } = setup();
      const f = deliveryFixture();
      const rerun = vi.fn(client.rerunFailedCheckRuns.bind(client));
      f.github.rerunFailedCheckRuns = rerun;
      state.checks.payload.check_runs = [failedCheck('first', '701'), failedCheck('second', '702')];
      state.reruns.set('701', { status: 204, payload: {} });
      state.reruns.set('702', {
        status,
        payload: status === 403 ? { message: 'API rate limit exceeded' } : {},
        ...(status === 403 ? { headers: { 'x-ratelimit-remaining': '0' } } : {}),
      });
      f.change((current) => {
        current.deliveryPr!.ciRerunHeadSha = 'b'.repeat(40);
        current.deliveryPr!.ciRerunCount = 2;
      });
      f.clock.advanceMs(1000);

      if (status === 403)
        await expect(f.reconcile()).rejects.toMatchObject({ code: 'RATE_LIMITED' });
      else await f.reconcile();

      expect(f.read().deliveryPr).toMatchObject({
        headSha,
        ciRerunHeadSha: headSha,
        ciRerunCount: 3,
        updatedAt: f.clock.now().toISOString(),
      });
      expect(f.read().deliveryCiReworkCount).toBeUndefined();
      expect(f.store.getTask(f.tenantId, f.task.id)).toEqual(f.task);
      expect(f.store.getCrewRun(f.tenantId, f.runId)!.state).toBe('done');
      expect(f.refreshReady).not.toHaveBeenCalled();
      expect(rerunCalls().map((call) => call.path)).toEqual([
        `${repoPath}/actions/runs/701/rerun-failed-jobs`,
        `${repoPath}/actions/runs/702/rerun-failed-jobs`,
      ]);

      await f.reconcile();

      expect(rerun.mock.calls.map((call) => call[1])).toEqual([
        { headSha, rerun: true },
        { headSha, rerun: false },
      ]);
      expect(rerunCalls()).toHaveLength(2);
      expect(f.read().deliveryPr).toBeUndefined();
      expect(f.read().deliveryCiReworkCount).toBe(1);
      expect(f.store.getTask(f.tenantId, f.task.id)!.attempt).toBe(f.task.attempt + 1);
      expect(f.read().taskLabels[f.task.id]!.retryGuidance!.text).toContain('first: failure');
      expect(f.read().taskLabels[f.task.id]!.retryGuidance!.text).toContain('second: failure');
    },
  );

  it.each(['checks', 'statuses'] as const)(
    'does not consume the rerun attempt when the %s read fails before any write',
    async (source) => {
      const { client, state, rerunCalls } = setup();
      const f = deliveryFixture();
      f.github.rerunFailedCheckRuns = client.rerunFailedCheckRuns.bind(client);
      state.checks.payload.check_runs = [failedCheck('first', '701')];
      state[source].status = 500;
      const before = f.read();

      await f.reconcile();

      expect(f.read()).toEqual(before);
      expect(rerunCalls()).toHaveLength(0);
      expect(f.refreshReady).not.toHaveBeenCalled();

      state[source].status = 200;
      await f.reconcile();
      expect(f.read().deliveryPr).toMatchObject({ ciRerunHeadSha: headSha, ciRerunCount: 1 });
      expect(rerunCalls()).toHaveLength(1);
    },
  );

  it('consumes an authorized rerun attempt when its first POST has an uncertain failure', async () => {
    const { client, state, rerunCalls } = setup();
    const f = deliveryFixture();
    f.github.rerunFailedCheckRuns = client.rerunFailedCheckRuns.bind(client);
    state.checks.payload.check_runs = [failedCheck('first', '701')];
    state.reruns.set('701', { status: 500, payload: {} });

    await f.reconcile();
    expect(f.read().deliveryPr).toMatchObject({ ciRerunHeadSha: headSha, ciRerunCount: 1 });
    expect(f.read().deliveryCiReworkCount).toBeUndefined();

    await f.reconcile();
    expect(rerunCalls()).toHaveLength(1);
    expect(f.read().deliveryCiReworkCount).toBe(1);
  });

  it('collects diagnostics after one rerun and reopens integration with bounded sanitized guidance', async () => {
    const f = deliveryFixture();
    await f.reconcile();
    const secret = `ghp_${'s'.repeat(30)}`;
    f.rerunFailedCheckRuns.mockResolvedValue({
      rerunTriggered: false,
      workflowRunIds: ['701'],
      failedChecks: [`test: failure\n${secret}\u0000`, `lint: failure ${'x'.repeat(5000)}`],
    });
    f.clock.advanceMs(1000);
    await f.reconcile();
    expect(f.rerunFailedCheckRuns.mock.calls[1]![1]).toEqual({ headSha, rerun: false });
    expect(f.read()).toMatchObject({
      deliveryCiReworkCount: 1,
      stage: 'in_dev',
      waitReason: 'none',
    });
    expect(f.read().deliveryPr).toBeUndefined();
    expect(f.store.getCrewRun(f.tenantId, f.runId)).toMatchObject({
      state: 'executing',
      updatedAt: f.clock.now().toISOString(),
    });
    expect(f.store.getTask(f.tenantId, f.task.id)).toMatchObject({
      attempt: f.task.attempt + 1,
      state: 'blocked',
      claimedBy: null,
      updatedAt: f.clock.now().toISOString(),
    });
    const guidance = f.read().taskLabels[f.task.id]!.retryGuidance!;
    expect(guidance.attempt).toBe(f.task.attempt + 1);
    expect(guidance.text).toContain('#42');
    expect(guidance.text).toContain('test: failure');
    expect(guidance.text).toContain('lint: failure');
    expect(guidance.text).not.toContain(secret);
    expect(
      [...guidance.text].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127),
    ).toBe(false);
    expect(guidance.text.length).toBeLessThanOrEqual(2048);
    expect(f.refreshReady).toHaveBeenCalledWith(
      f.credential,
      expect.objectContaining({ run: expect.objectContaining({ state: 'executing' }) }),
      'ci-reconcile',
      'reconcile',
    );
    expect(f.notifyTelemetryInvalidated).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledWith(f.scope.scopeId);
  });

  it.each(['absent', 'no-op'] as const)(
    'recovers immediately when failed-job rerun support is %s',
    async (support) => {
      const f = deliveryFixture();
      if (support === 'absent') delete f.github.rerunFailedCheckRuns;
      else
        f.rerunFailedCheckRuns.mockResolvedValue({
          rerunTriggered: false,
          workflowRunIds: [],
          failedChecks: ['external build: failure'],
        });
      await f.reconcile();
      expect(f.read().deliveryPr).toBeUndefined();
      expect(f.read().deliveryCiReworkCount).toBe(1);
      expect(f.store.getTask(f.tenantId, f.task.id)!.attempt).toBe(3);
      expect(f.refreshReady).toHaveBeenCalledOnce();
      expect(f.rerunFailedCheckRuns).toHaveBeenCalledTimes(support === 'absent' ? 0 : 1);
      const text = f.read().taskLabels[f.task.id]!.retryGuidance!.text;
      expect(text).toContain('#42');
      if (support === 'no-op') expect(text).toContain('external build: failure');
    },
  );

  it('resets passed QA, supersedes its verification jobs and fences only the integration producer', async () => {
    const f = deliveryFixture();
    delete f.github.rerunFailedCheckRuns;
    f.change((current) => {
      current.qaState = 'passed';
      current.qaAttempt = 3;
      current.reviewedIntegrationSha = headSha;
      current.reviewedIntegrationTreeSha = 'c'.repeat(40);
      current.coordination!.assignments.push(
        f.assignment({ assignmentId: 'unrelated-producer', taskId: 'another-task' }),
      );
    });
    f.clock.advanceMs(1000);
    await f.reconcile();
    const current = f.read();
    expect(current).toMatchObject({ qaState: 'idle', qaAttempt: 4 });
    expect(current.reviewedIntegrationSha).toBeUndefined();
    expect(current.reviewedIntegrationTreeSha).toBeUndefined();
    expect(f.supersedePriorQaVerificationJobsInTx).toHaveBeenCalledWith(
      expect.objectContaining({ qaState: 'idle', qaAttempt: 4 }),
      f.clock.now().toISOString(),
    );
    expect(current.coordination!.assignments).toEqual([
      expect.objectContaining({
        assignmentId: 'producer-1',
        state: 'fenced',
        updatedAt: f.clock.now().toISOString(),
      }),
      expect.objectContaining({ assignmentId: 'unrelated-producer', state: 'completed' }),
    ]);
  });

  it('preserves non-passed QA attempts during CI recovery', async () => {
    const f = deliveryFixture();
    delete f.github.rerunFailedCheckRuns;
    f.change((current) => {
      current.qaState = 'idle';
      current.qaAttempt = 2;
    });
    await f.reconcile();
    expect(f.read()).toMatchObject({ qaState: 'idle', qaAttempt: 2 });
    expect(f.supersedePriorQaVerificationJobsInTx).not.toHaveBeenCalled();
  });

  it.each([0, 1, 2])(
    'permits at most two integration reworks (already used: %i)',
    async (count) => {
      const f = deliveryFixture();
      delete f.github.rerunFailedCheckRuns;
      f.change((current) => {
        current.deliveryCiReworkCount = count;
      });
      const before = f.read();
      await f.reconcile();
      if (count < 2) {
        expect(f.read().deliveryCiReworkCount).toBe(count + 1);
        expect(f.read().deliveryPr).toBeUndefined();
        expect(f.refreshReady).toHaveBeenCalledOnce();
      } else {
        expect(f.read()).toEqual(before);
        expect(f.store.getTask(f.tenantId, f.task.id)).toEqual(f.task);
        expect(f.store.getCrewRun(f.tenantId, f.runId)!.state).toBe('done');
        expect(f.refreshReady).not.toHaveBeenCalled();
      }
    },
  );

  it.each([403, 404, 422, 'no eligible workflow'] as const)(
    'records a non-triggered first rerun at the rework cap (%s)',
    async (response) => {
      const { client, state, rerunCalls } = setup();
      const f = deliveryFixture();
      const mutationAuthorizations = vi.fn();
      const rerun = vi.fn<NonNullable<SharedGitHubExtendedApi['rerunFailedCheckRuns']>>(
        (repository, input, authorizeWrite) =>
          client.rerunFailedCheckRuns(repository, input, () => {
            mutationAuthorizations();
            authorizeWrite?.();
          }),
      );
      f.github.rerunFailedCheckRuns = rerun;
      const hasWorkflow = typeof response === 'number';
      state.checks.payload.check_runs = [failedCheck('test', hasWorkflow ? '701' : undefined)];
      if (hasWorkflow) state.reruns.set('701', { status: response, payload: {} });
      f.change((current) => {
        current.deliveryCiReworkCount = 2;
      });
      const before = f.read();
      const runBefore = f.store.getCrewRun(f.tenantId, f.runId);
      f.clock.advanceMs(1000);

      await f.reconcile();

      const tracked = {
        ...before,
        deliveryPr: {
          ...before.deliveryPr!,
          ciRerunHeadSha: headSha,
          ciRerunCount: 1,
          updatedAt: f.clock.now().toISOString(),
        },
      };
      expect(await rerun.mock.results[0]!.value).toMatchObject({ rerunTriggered: false });
      expect(f.read()).toEqual(tracked);
      expect(rerunCalls()).toHaveLength(hasWorkflow ? 1 : 0);
      expect(mutationAuthorizations).toHaveBeenCalledTimes(hasWorkflow ? 1 : 0);

      for (let tick = 0; tick < 2; tick++) {
        f.clock.advanceMs(1000);
        await f.reconcile();
        expect(f.read()).toEqual(tracked);
      }

      expect(rerun.mock.calls.map((call) => call[1])).toEqual([
        { headSha, rerun: true },
        { headSha, rerun: false },
        { headSha, rerun: false },
      ]);
      expect(rerunCalls()).toHaveLength(hasWorkflow ? 1 : 0);
      expect(mutationAuthorizations).toHaveBeenCalledTimes(hasWorkflow ? 1 : 0);
      expect(f.store.getTask(f.tenantId, f.task.id)).toEqual(f.task);
      expect(f.store.getCrewRun(f.tenantId, f.runId)).toEqual(runBefore);
      expect(f.refreshReady).not.toHaveBeenCalled();
      expect(f.notifyTelemetryInvalidated).not.toHaveBeenCalled();
      expect(f.notify).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    're-authorizes inside the transaction after rerunTriggered=%s',
    async (rerunTriggered) => {
      const f = deliveryFixture();
      const before = f.read();
      f.rerunFailedCheckRuns.mockResolvedValue({
        rerunTriggered,
        workflowRunIds: [],
        failedChecks: [],
      });
      let inTransaction = false;
      const transaction = f.store.transaction.bind(f.store);
      vi.spyOn(f.store, 'transaction').mockImplementation((work) => {
        inTransaction = true;
        try {
          return transaction(work);
        } finally {
          inTransaction = false;
        }
      });
      const originalAuthorize = f.authorize.getMockImplementation()!;
      f.authorize.mockImplementation(() => {
        if (inTransaction) throw new PostboxError('FORBIDDEN', 'reconcile permission revoked');
        return originalAuthorize();
      });
      await expect(f.reconcile()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(f.read()).toEqual(before);
      expect(f.store.getTask(f.tenantId, f.task.id)).toEqual(f.task);
      expect(f.refreshReady).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['head', true],
    ['head', false],
    ['merged', true],
    ['merged', false],
    ['closed', true],
    ['closed', false],
  ] as const)(
    'rejects a changed %s after the adapter await (rerunTriggered=%s)',
    async (change, rerunTriggered) => {
      const f = deliveryFixture();
      f.rerunFailedCheckRuns.mockImplementation(async () => {
        f.change((current) => {
          if (change === 'head') current.deliveryPr!.headSha = 'b'.repeat(40);
          else
            current.deliveryPr![change === 'merged' ? 'mergedAt' : 'closedAt'] = f.clock
              .now()
              .toISOString();
        });
        return { rerunTriggered, workflowRunIds: [], failedChecks: ['test: failure'] };
      });
      await f.reconcile();
      const current = f.read();
      expect(current.deliveryPr?.ciRerunHeadSha).toBeUndefined();
      expect(current.deliveryPr?.ciRerunCount).toBeUndefined();
      expect(current.deliveryCiReworkCount).toBeUndefined();
      expect(f.store.getTask(f.tenantId, f.task.id)).toEqual(f.task);
      expect(f.store.getCrewRun(f.tenantId, f.runId)!.state).toBe('done');
      expect(f.refreshReady).not.toHaveBeenCalled();
    },
  );

  it('fences the adapter mutation callback when the tracked head changes before a rerun POST', async () => {
    const f = deliveryFixture();
    const post = vi.fn();
    f.rerunFailedCheckRuns.mockImplementation(async (_scope, _input, authorizeWrite) => {
      f.change((current) => {
        current.deliveryPr!.headSha = 'b'.repeat(40);
      });
      authorizeWrite!();
      post();
      return { rerunTriggered: true, workflowRunIds: ['701'], failedChecks: [] };
    });
    await expect(f.reconcile()).rejects.toMatchObject({ code: 'STALE_REVISION' });
    expect(post).not.toHaveBeenCalled();
    expect(f.read().deliveryCiReworkCount).toBeUndefined();
  });

  it.each(['head', 'merged', 'closed'] as const)(
    'does not record an attempted rerun after an error if the tracked PR became %s',
    async (change) => {
      const f = deliveryFixture();
      f.rerunFailedCheckRuns.mockImplementation(async (_scope, _input, authorizeWrite) => {
        authorizeWrite!();
        f.change((current) => {
          if (change === 'head') current.deliveryPr!.headSha = 'b'.repeat(40);
          else
            current.deliveryPr![change === 'merged' ? 'mergedAt' : 'closedAt'] = f.clock
              .now()
              .toISOString();
        });
        throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
      });

      await f.reconcile();

      expect(f.read().deliveryPr?.ciRerunHeadSha).toBeUndefined();
      expect(f.read().deliveryPr?.ciRerunCount).toBeUndefined();
      expect(f.read().deliveryCiReworkCount).toBeUndefined();
      expect(f.store.getTask(f.tenantId, f.task.id)).toEqual(f.task);
      expect(f.refreshReady).not.toHaveBeenCalled();
    },
  );

  it('re-authorizes the transaction that records an attempted rerun after an adapter error', async () => {
    const f = deliveryFixture();
    const before = f.read();
    f.rerunFailedCheckRuns.mockImplementation(async (_scope, _input, authorizeWrite) => {
      authorizeWrite!();
      throw new GitHubFailure('EXTERNAL_UNAVAILABLE', false);
    });
    let inTransaction = false;
    const transaction = f.store.transaction.bind(f.store);
    vi.spyOn(f.store, 'transaction').mockImplementation((work) => {
      inTransaction = true;
      try {
        return transaction(work);
      } finally {
        inTransaction = false;
      }
    });
    const originalAuthorize = f.authorize.getMockImplementation()!;
    f.authorize.mockImplementation(() => {
      if (inTransaction) throw new PostboxError('FORBIDDEN', 'reconcile permission revoked');
      return originalAuthorize();
    });

    await expect(f.reconcile()).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(f.read()).toEqual(before);
    expect(f.store.getTask(f.tenantId, f.task.id)).toEqual(f.task);
    expect(f.refreshReady).not.toHaveBeenCalled();
  });

  it.each(['changed-head', 'merged', 'closed'] as const)(
    'does not rework a remotely %s PR',
    async (status) => {
      const f = deliveryFixture();
      const open = await f.getPullRequestStatus(f.scope, 42);
      f.getPullRequestStatus.mockResolvedValue({
        ...open,
        headSha: status === 'changed-head' ? 'b'.repeat(40) : headSha,
        merged: status === 'merged',
        state: status === 'closed' ? 'closed' : 'open',
        ...(status === 'merged' ? { mergeCommitSha: 'c'.repeat(40) } : {}),
      });
      await f.reconcile();
      expect(f.rerunFailedCheckRuns).not.toHaveBeenCalled();
      expect(f.refreshReady).not.toHaveBeenCalled();
      expect(f.read().deliveryCiReworkCount).toBeUndefined();
      expect(f.store.getTask(f.tenantId, f.task.id)).toEqual(f.task);
      if (status === 'merged') expect(f.read().deliveryPr?.mergedAt).toBeDefined();
    },
  );

  it('skips an already merged tracked PR before any adapter calls', async () => {
    const f = deliveryFixture();
    f.change((current) => {
      current.deliveryPr!.mergedAt = f.clock.now().toISOString();
    });
    await f.reconcile();
    expect(f.mergePullRequestIfReady).not.toHaveBeenCalled();
    expect(f.getPullRequestStatus).not.toHaveBeenCalled();
    expect(f.rerunFailedCheckRuns).not.toHaveBeenCalled();
  });

  it('completes active and suspect planning assignments and removes only their quarantines', () => {
    const f = deliveryFixture();
    f.change((current) => {
      current.planningState = 'suspect';
      current.coordination!.assignments = [
        f.assignment({ assignmentId: 'planning-active', kind: 'planning', state: 'active' }),
        f.assignment({ assignmentId: 'planning-suspect', kind: 'planning', state: 'suspect' }),
        f.assignment({ assignmentId: 'planning-fenced', kind: 'planning', state: 'fenced' }),
        f.assignment({ assignmentId: 'work-suspect', state: 'suspect' }),
      ];
      current.coordination!.quarantines = current.coordination!.assignments.map((a) => ({
        assignmentId: a.assignmentId,
        scopeId: a.scopeId,
        poolId: a.poolId,
        hostId: a.hostId,
        workspaceId: a.workspaceId,
        reason: 'lease expired',
      }));
    });
    f.store.transaction(() => {
      const context = f.authorize();
      f.delivery.completeRun(context);
      f.store.putSharedRun(context.metadata);
    });
    expect(f.read().planningState).toBe('complete');
    expect(f.read().coordination!.assignments.map((a) => [a.assignmentId, a.state])).toEqual([
      ['planning-active', 'completed'],
      ['planning-suspect', 'completed'],
      ['planning-fenced', 'fenced'],
      ['work-suspect', 'suspect'],
    ]);
    expect(f.read().coordination!.quarantines.map((q) => q.assignmentId)).toEqual([
      'planning-fenced',
      'work-suspect',
    ]);
  });

  it('updates the existing open PR after the recovered integration has a newly verified revision', async () => {
    const f = deliveryFixture();
    const originalPr = f.read().deliveryPr!;
    delete f.github.rerunFailedCheckRuns;
    f.change((current) => {
      current.qaState = 'passed';
      current.qaAttempt = 0;
      current.reviewedIntegrationSha = headSha;
      current.reviewedIntegrationTreeSha = 'b'.repeat(40);
    });
    await f.reconcile();
    const revisedHead = 'c'.repeat(40);
    const revisedTree = 'd'.repeat(40);
    const now = f.clock.now().toISOString();
    const integration = f.store.getTask(f.tenantId, f.task.id)!;
    f.store.updateTask({ ...integration, state: 'completed' });
    f.store.upsertRunGitState({
      tenantId: f.tenantId,
      crewRunId: f.runId,
      baseBranch: 'main',
      baseSha: '0'.repeat(40),
      integrationBranch: originalPr.headBranch,
      integrationSha: revisedHead,
      updatedAt: now,
    });
    f.store.upsertTaskAttemptGit({
      tenantId: f.tenantId,
      crewRunId: f.runId,
      taskId: integration.id,
      attempt: integration.attempt,
      baseSha: headSha,
      reviewedSha: revisedHead,
      integratedSha: revisedHead,
      rescueRef: null,
      updatedAt: now,
    });
    f.change((current) => {
      current.qaStage = 'required';
      current.qaState = 'passed';
      current.reviewedIntegrationSha = revisedHead;
      current.reviewedIntegrationTreeSha = revisedTree;
      current.qaReports = [
        {
          runId: f.runId,
          attempt: current.qaAttempt!,
          reviewedIntegrationSha: revisedHead,
          verdict: 'QA_PASS',
          criteriaChecks: [{ criterion: 'Integration works', passed: true }],
          commandEvidence: [{ command: 'npm test', exitCode: 0 }],
          findings: [],
        },
      ];
    });
    f.github.getIntegrationRevision = vi.fn(async () => ({
      headSha: revisedHead,
      treeSha: revisedTree,
    }));
    f.github.getIssue = vi.fn(async () => ({
      id: '100',
      number: 10,
      title: 'Deliver the integration',
      body: '',
      labels: ['crew'],
      state: 'open',
      pullRequest: false,
      appCreator: true,
    }));
    f.github.listPullRequests = vi.fn(async () => [
      {
        number: originalPr.prNumber,
        url: originalPr.prUrl,
        headBranch: originalPr.headBranch,
        headSha: revisedHead,
        baseBranch: 'main',
      },
    ]);
    const upsert = vi.fn<NonNullable<SharedGitHubExtendedApi['upsertPullRequest']>>(
      async (_scope, input, authorizeWrite) => {
        authorizeWrite?.();
        return {
          number: input.number!,
          url: originalPr.prUrl,
          headBranch: input.headBranch,
          headSha: input.headSha,
          baseBranch: input.baseBranch,
        };
      },
    );
    f.github.upsertPullRequest = upsert;
    await f.delivery.advanceDelivery(f.authorize, 'redelivery', 'reconcile');
    expect(upsert).toHaveBeenCalledOnce();
    expect(upsert.mock.calls[0]![1]).toMatchObject({
      number: 42,
      headSha: revisedHead,
      headBranch: originalPr.headBranch,
      baseBranch: 'main',
    });
    expect(upsert.mock.calls[0]![1].body).toContain(`QA_PASS on ${revisedHead} (attempt 1)`);
    expect(f.read()).toMatchObject({
      stage: 'delivered',
      deliveryCiReworkCount: 1,
      deliveryPr: { prNumber: 42, headSha: revisedHead, prUrl: originalPr.prUrl },
    });
    expect(f.read().deliveryPr?.ciRerunHeadSha).toBeUndefined();
    expect(f.store.getCrewRun(f.tenantId, f.runId)!.state).toBe('done');
  });
});
