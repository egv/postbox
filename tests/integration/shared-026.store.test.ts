import { buildServices } from '../../src/services/container';
import { buildApp } from '../../src/http/app';
import { FakeSpawner } from '../../src/services/spawner';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import {
  sharedHarness,
  tokens,
  scopeInput,
  grantInput,
  registerInput,
  envelope,
  mcpResult,
  type SharedHarness,
} from '../helpers/shared-026';
let h: SharedHarness | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
  h = undefined;
});
describe.each(['memory', 'sqlite'] as const)('%s shared transactions', (kind) => {
  it('serializes scope CAS/idempotency, rejects changed replay and remote identity mismatch', async () => {
    h = await sharedHarness(kind, { inProcess: true });
    const [a, b] = await Promise.all([
      h.request('scope_put', scopeInput('a')),
      h.request('scope_put', scopeInput('b')),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? 'a' : 'b';
    expect(await h.request('scope_put', scopeInput(winner))).toEqual(a.status === 200 ? a : b);
    expect(
      (await h.request('scope_put', { ...scopeInput(winner), maxConcurrent: 2 })).body.code,
    ).toBe('CONFLICT');
    expect(
      (
        await h.request('scope_put', {
          ...scopeInput('identity'),
          expectedRevision: 1,
          repositoryId: '21',
        })
      ).status,
    ).toBe(403);
  });
  it('rolls back scope plus replay/tenant after a forced persistence error; retry succeeds once', async () => {
    h = await sharedHarness(kind, { inProcess: true });
    const insert = vi.spyOn(h.store, 'insertTenant').mockImplementationOnce(() => {
      throw new Error('causal tenant failure');
    });
    expect((await h.request('scope_put', scopeInput())).status).toBe(500);
    insert.mockRestore();
    expect(h.store.getTenant('shared:collaboration')).toBeUndefined();
    expect((await h.request('scope_put', scopeInput())).body.revision).toBe(1);
    expect((await h.request('scope_put', scopeInput())).body.revision).toBe(1);
  });
  it('keeps heartbeat replay expiry stable and rejects stale session generation/current grants', async () => {
    h = await sharedHarness(kind, { inProcess: true });
    expect((await h.request('scope_put', scopeInput())).status).toBe(200);
    expect((await h.request('grant_put', grantInput(), tokens.contributor)).status).toBe(200);
    const first = (await h.request('host_register', registerInput(), tokens.contributor)).body;
    const beat = {
      ...envelope('beat'),
      scopeId: 'scope',
      sessionId: first.sessionId,
      generation: 0,
      activity: 'ready',
    };
    const before = await h.request('heartbeat', beat, tokens.contributor);
    h.clock.advanceMs(1000);
    expect(await h.request('heartbeat', beat, tokens.contributor)).toEqual(before);
    const next = (
      await h.request(
        'host_register',
        { ...registerInput('next'), bootId: 'boot-next' },
        tokens.contributor,
      )
    ).body;
    expect(next.generation).toBe(1);
    expect((await h.request('heartbeat', beat, tokens.contributor)).body.code).toBe(
      'STALE_ASSIGNMENT',
    );
    expect(
      (
        await h.request(
          'grant_put',
          { ...grantInput('revoke'), expectedRevision: 1, enabled: false },
          tokens.contributor,
        )
      ).status,
    ).toBe(200);
    expect(
      (await h.request('host_register', { ...registerInput('after-revoke') }, tokens.contributor))
        .status,
    ).toBe(403);
  });
});
it('reopens disposable SQLite without losing scope/grant/session/replay state', async () => {
  h = await sharedHarness('sqlite', { inProcess: true });
  expect((await h.request('scope_put', scopeInput())).status).toBe(200);
  expect((await h.request('grant_put', grantInput(), tokens.contributor)).status).toBe(200);
  const session = await h.request('host_register', registerInput(), tokens.contributor);
  // A second connection proves durable replay against committed state, not a service-local cache.
  const reopened = new SqliteStore(h.dbPath);
  const restartedServices = buildServices(h.services.config, reopened, h.clock, new FakeSpawner());
  const restartedApp = buildApp(restartedServices);
  await restartedApp.ready();
  try {
    const sharedReader = reopened as unknown as {
      listSharedSessions(tenantId: string, scopeId: string): Array<{ sessionId: string }>;
    };
    expect(
      sharedReader.listSharedSessions('shared:collaboration', 'scope').map((s) => s.sessionId),
    ).toEqual([session.body.sessionId]);
    for (const [path, input, token, expected] of [
      ['/v1/shared/scopes/put', scopeInput(), tokens.operator, { scopeId: 'scope', revision: 1 }],
      [
        '/v1/shared/grants/put',
        grantInput(),
        tokens.contributor,
        { poolId: 'pool-a', revision: 1 },
      ],
      ['/v1/shared/hosts/register', registerInput(), tokens.contributor, session.body],
    ] as const) {
      const response = await restartedApp.inject({
        method: 'POST',
        url: path,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        payload: input,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject(expected);
    }
  } finally {
    await restartedApp.close();
    reopened.close();
  }
});

describe.each(['memory', 'sqlite'] as const)('%s status foundation', (kind) => {
  it('projects native shared run state without private roots and enforces observer/participant scopes', async () => {
    h = await sharedHarness(kind, { inProcess: true });
    expect((await h.request('scope_put', scopeInput())).status).toBe(200);
    const now = h.clock.now().toISOString();
    h.store.insertCrewRun({
      id: 'shared-run',
      tenantId: 'shared:collaboration',
      brief: 'PRIVATE BRIEF',
      workingContext: { repoPath: h.root, isolation: 'shared' },
      config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 3, models: {} },
      state: 'planning',
      summary: null,
      createdAt: now,
      updatedAt: now,
    });
    h.store.putSharedRun({
      tenantId: 'shared:collaboration',
      runId: 'shared-run',
      scopeId: 'scope',
      parentIssueId: '30',
      planningAttempt: 0,
      planningState: 'queued',
      projectionState: 'pending',
      taskLabels: {},
      memberIdentities: [],
    });
    const input = { contractVersion: '1.0', correlationId: 'status', runId: 'shared-run' };
    const http = await h.request('status', input);
    expect(http).toEqual({
      status: 200,
      body: {
        runId: 'shared-run',
        scopeId: 'scope',
        coordinationMode: 'hybrid',
        pactTimeoutSeconds: 600,
        revision: 0,
        state: 'planning',
        parentIssueId: '30',
        tasks: [],
        members: [],
        projectionState: 'pending',
        updatedAt: now,
        planningAttempt: 0,
        planningState: 'queued',
        leases: [],
      },
    });
    const client = await h.loopbackMcp(tokens.operator);
    const mcp = await mcpResult(client, 'status', input);
    expect(mcp).toMatchObject({ isError: false, body: http.body });
    expect(JSON.stringify(mcp)).not.toContain('PRIVATE');
    expect(JSON.stringify(mcp)).not.toContain(h.root);
    expect((await h.request('status', input, tokens.contributor)).status).toBe(403);
    h.shared.credentials[0]!.scopeIds = [];
    expect((await h.request('status', input)).status).toBe(404);
  });
});

describe.each(['memory', 'sqlite'] as const)('%s audit and session fencing', (kind) => {
  it('persists authenticated audit/correlation identity and rolls back registration actor/session/presence/replay together', async () => {
    h = await sharedHarness(kind, { inProcess: true });
    expect((await h.request('scope_put', scopeInput())).status).toBe(200);
    expect(
      h.store.getSharedRequest('shared:collaboration', 'operator', 'scope_put', 'scope'),
    ).toMatchObject({
      correlationId: 'correlation',
      userId: 'user-operator',
      poolId: null,
      createdAt: h.clock.now().toISOString(),
    });
    expect((await h.request('grant_put', grantInput(), tokens.contributor)).status).toBe(200);
    const put = vi.spyOn(h.store, 'putSharedRequest').mockImplementationOnce(() => {
      throw new Error('registration replay persistence failed');
    });
    expect((await h.request('host_register', registerInput(), tokens.contributor)).status).toBe(
      500,
    );
    put.mockRestore();
    expect(h.store.listSharedSessions('shared:collaboration', 'scope')).toEqual([]);
    expect(h.store.listActors('shared:collaboration')).toEqual([]);
    expect(h.store.listPresence('shared:collaboration')).toEqual([]);
    expect(
      (await h.request('host_register', registerInput(), tokens.contributor)).body.generation,
    ).toBe(0);
  });
  it('fences previous generations across scopes for the same user/pool/host/agent tuple', async () => {
    h = await sharedHarness(kind, { inProcess: true });
    for (const credential of h.shared.credentials) credential.scopeIds.push('scope-b');
    expect((await h.request('scope_put', scopeInput())).status).toBe(200);
    expect(
      (await h.request('scope_put', { ...scopeInput('scope-b'), scopeId: 'scope-b' })).status,
    ).toBe(200);
    expect((await h.request('grant_put', grantInput(), tokens.contributor)).status).toBe(200);
    expect(
      (
        await h.request(
          'grant_put',
          { ...grantInput('grant-b'), scopeId: 'scope-b' },
          tokens.contributor,
        )
      ).status,
    ).toBe(200);
    const first = (await h.request('host_register', registerInput(), tokens.contributor)).body;
    expect(
      (
        await h.request(
          'host_register',
          { ...registerInput('register-b'), scopeId: 'scope-b' },
          tokens.contributor,
        )
      ).body.generation,
    ).toBe(1);
    expect(
      (
        await h.request(
          'heartbeat',
          {
            ...envelope('old'),
            scopeId: 'scope',
            sessionId: first.sessionId,
            generation: 0,
            activity: 'old',
          },
          tokens.contributor,
        )
      ).body.code,
    ).toBe('STALE_ASSIGNMENT');
  });
});
