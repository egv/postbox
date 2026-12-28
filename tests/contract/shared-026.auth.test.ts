import { loadConfig } from '../../src/config/config';
import { sharedCatalog } from '../../src/contracts/shared';
import { buildServices } from '../../src/services/container';
import { MemoryStore } from '../../src/store/memory';
import { afterEach, describe, expect, it } from 'vitest';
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
  await h?.close();
  h = undefined;
});

describe.each(['memory', 'sqlite'] as const)('%s shared auth and contracts', (kind) => {
  it.each([null, 'wrong', tokens.contributor])(
    'denies unauthorized scope mutation with %s before verification/effects',
    async (token) => {
      h = await sharedHarness(kind);
      const result = await h.request('scope_put', scopeInput(), token);
      expect(result.status).toBe(token === tokens.contributor ? 403 : 401);
      expect(result.body).toMatchObject({
        code: token === tokens.contributor ? 'FORBIDDEN' : 'UNAUTHENTICATED',
        correlationId: expect.any(String),
      });
      expect(h.identityCalls()).toBe(0);
      expect(h.store.getTenant('shared:collaboration')).toBeUndefined();
    },
  );
  it('executes the five HTTP/MCP foundation operations with dedicated identities and resolved schemas', async () => {
    h = await sharedHarness(kind, { inProcess: true });
    expect((await h.request('scope_put', scopeInput())).body).toMatchObject({
      scopeId: 'scope',
      revision: 1,
    });
    expect(h.identityCalls()).toBe(1);
    const client = await h.mcp({
      tenantId: 'forged',
      actorId: 'forged',
      sharedBearer: tokens.contributor,
    });
    const catalog = await client.listTools();
    expect(catalog.tools.map((t) => t.name).sort()).toEqual(
      [
        'admit',
        'plan',
        'reconcile',
        'scope_put',
        'grant_put',
        'host_register',
        'heartbeat',
        'status',
        'blackboard',
        'pact_propose',
        'pact_respond',
        'coordination_complete',
        'conflict_report',
        'claim',
        'lease_renew',
        'outcome',
        'review',
        'recover',
        'inbox',
        'inbox_ack',
        'change_request',
        'change_decide',
        'change_amend',
        'question_ask',
        'question_sync',
        'qa_submit',
        'verification_inbox',
        'verification_claim',
        'verification_renew',
        'verification_report',
      ]
        .map((n) => 'postbox_shared_' + n)
        .sort(),
    );
    for (const tool of catalog.tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(JSON.stringify(tool.inputSchema)).not.toContain('"$ref"');
    }
    const grant = await mcpResult(client, 'grant_put', grantInput());
    expect(grant).toMatchObject({
      isError: false,
      body: { ownerUserId: 'user-a', poolId: 'pool-a', revision: 1 },
    });
    const registration = await h.request('host_register', registerInput(), tokens.contributor);
    expect(registration.status).toBe(200);
    expect(registration.body).toMatchObject({
      userId: 'user-a',
      poolId: 'pool-a',
      generation: 0,
      roles: ['planner', 'worker', 'reviewer'],
    });
    const heartbeat = await mcpResult(client, 'heartbeat', {
      ...envelope('heartbeat'),
      scopeId: 'scope',
      sessionId: registration.body.sessionId,
      generation: 0,
      activity: 'ready',
    });
    expect(heartbeat.isError).toBe(false);
    expect(heartbeat.body.sessionId).toBe(registration.body.sessionId);
    const missingStatus = await h.request('status', {
      contractVersion: '1.0',
      correlationId: 'status',
      runId: 'missing',
    });
    expect(missingStatus).toMatchObject({
      status: 404,
      body: { code: 'NOT_FOUND', correlationId: 'status' },
    });
    expect(h.spawner.requests).toHaveLength(0);
  });
  it.each([
    { maxConcurrent: 33 },
    { maxConcurrent: 1.5 },
    { owner: '' },
    { repositoryId: '020' },
    { requiredChecks: [] },
    { requiredChecks: ['test', 'test'] },
    { acceptedDesignReceiptId: 'x'.repeat(129) },
    { contractVersion: '2.0' },
    { unknown: 'must-not-appear-in-error' },
  ])('rejects schema bounds/unknown fields before effects: %j', async (patch) => {
    h = await sharedHarness(kind);
    const input = { ...scopeInput(), ...patch };
    const http = await h.request('scope_put', input);
    expect(http.status).toBe(400);
    expect(http.body.code).toBe('BAD_REQUEST');
    const client = await h.mcp({
      tenantId: 'default',
      actorId: null,
      sharedBearer: tokens.operator,
    });
    const mcp = await mcpResult(client, 'scope_put', input);
    expect(mcp).toMatchObject({ isError: true, body: { code: 'BAD_REQUEST' } });
    expect(JSON.stringify([http, mcp])).not.toContain('must-not-appear-in-error');
    expect(h.identityCalls()).toBe(0);
  });
  it('revalidates revocation, expiry, audience, owner and registration ceilings before replay', async () => {
    h = await sharedHarness(kind);
    expect((await h.request('scope_put', scopeInput())).status).toBe(200);
    expect((await h.request('grant_put', grantInput(), tokens.other)).status).toBe(403);
    expect(
      (
        await h.request(
          'grant_put',
          { ...grantInput('cap'), capabilities: ['ungranted'] },
          tokens.contributor,
        )
      ).status,
    ).toBe(403);
    expect((await h.request('grant_put', grantInput(), tokens.contributor)).status).toBe(200);
    expect(
      (
        await h.request(
          'host_register',
          { ...registerInput('bad'), workspaceIds: ['foreign'] },
          tokens.contributor,
        )
      ).status,
    ).toBe(403);
    expect((await h.request('host_register', registerInput(), tokens.contributor)).status).toBe(
      200,
    );
    h.shared.credentials[1]!.revokedAt = h.clock.now().toISOString();
    expect((await h.request('host_register', registerInput(), tokens.contributor)).status).toBe(
      401,
    );
    h.shared.credentials[1]!.revokedAt = null;
    h.shared.credentials[1]!.expiresAt = '2000-01-01T00:00:00.000Z';
    expect((await h.request('host_register', registerInput(), tokens.contributor)).status).toBe(
      401,
    );
    h.shared.credentials[0]!.audience = 'legacy';
    expect((await h.request('scope_put', scopeInput())).status).toBe(401);
  });
});

it('executes real loopback MCP protocol with HTTP parity and current credential revocation', async () => {
  h = await sharedHarness();
  const client = await h.loopbackMcp(tokens.operator);
  const result = await mcpResult(client, 'scope_put', scopeInput());
  expect(result).toMatchObject({ isError: false, body: { scopeId: 'scope', revision: 1 } });
  expect((await h.request('scope_put', scopeInput())).body).toEqual(result.body);
  const catalog = await client.listTools();
  const expectedToolNames = sharedCatalog.map((tool) => tool.name).sort();
  expect(catalog.tools).toHaveLength(30);
  expect(catalog.tools.map((tool) => tool.name).sort()).toEqual(expectedToolNames);
  expect(expectedToolNames).toEqual(
    expect.arrayContaining([
      'postbox_shared_blackboard',
      'postbox_shared_pact_propose',
      'postbox_shared_pact_respond',
      'postbox_shared_coordination_complete',
      'postbox_shared_conflict_report',
      'postbox_shared_qa_submit',
      'postbox_shared_question_ask',
      'postbox_shared_question_sync',
      'postbox_shared_verification_inbox',
      'postbox_shared_verification_claim',
      'postbox_shared_verification_renew',
      'postbox_shared_verification_report',
    ]),
  );
  h.shared.credentials[0]!.revokedAt = h.clock.now().toISOString();
  expect(await mcpResult(client, 'scope_put', scopeInput())).toMatchObject({
    isError: true,
    body: { code: 'UNAUTHENTICATED', correlationId: 'correlation' },
  });
});

it('fails closed for unsafe listener profiles and absent/malformed shared registry/key material', async () => {
  expect(() => loadConfig({ POSTBOX_LISTENER_PROFILE: 'combined' })).toThrow();
  expect(() => loadConfig({ POSTBOX_LISTENER_PROFILE: 'shared' })).toThrow();
  h = await sharedHarness();
  for (const shared of [
    { ...h.shared, replayKey: Buffer.alloc(0) },
    { ...h.shared, credentials: [{ ...h.shared.credentials[0]!, maxConcurrent: 100 }] },
    { ...h.shared, credentials: [{ ...h.shared.credentials[0]!, tokenHash: 'not-a-digest' }] },
  ]) {
    const store = new MemoryStore();
    try {
      expect(() => buildServices({ ...h!.services.config, shared }, store)).toThrow();
      expect(store.getTenant('default')).toBeUndefined();
    } finally {
      store.close();
    }
  }
});

describe.each(['memory', 'sqlite'] as const)('%s current repository ceiling', (kind) => {
  it('rejects revoked repository authority before grant/registration replay and preserves shared rows', async () => {
    h = await sharedHarness(kind);
    expect((await h.request('scope_put', scopeInput())).status).toBe(200);
    expect((await h.request('grant_put', grantInput(), tokens.contributor)).status).toBe(200);
    expect((await h.request('host_register', registerInput(), tokens.contributor)).status).toBe(
      200,
    );
    const sessions = h.store.listSharedSessions('shared:collaboration', 'scope');
    h.shared.credentials[1]!.repositories = [];
    expect((await h.request('grant_put', grantInput(), tokens.contributor)).status).toBe(403);
    expect((await h.request('host_register', registerInput(), tokens.contributor)).status).toBe(
      403,
    );
    expect(h.store.listSharedSessions('shared:collaboration', 'scope')).toEqual(sessions);
  });
});

describe.each(['memory', 'sqlite'] as const)('%s planner consent and ceilings', (kind) => {
  it.each(['credential', 'designation', 'grant'] as const)(
    'requires independent planner %s consent before registration',
    async (missing) => {
      h = await sharedHarness(kind);
      expect(
        (
          await h.request('scope_put', {
            ...scopeInput(),
            ...(missing === 'designation' ? { plannerPoolIds: [] } : {}),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await h.request(
            'grant_put',
            { ...grantInput(), ...(missing === 'grant' ? { roles: ['worker', 'reviewer'] } : {}) },
            tokens.contributor,
          )
        ).status,
      ).toBe(200);
      if (missing === 'credential') h.shared.credentials[1]!.permissions = ['contribute'];
      expect((await h.request('host_register', registerInput(), tokens.contributor)).status).toBe(
        403,
      );
      expect(h.store.listSharedSessions('shared:collaboration', 'scope')).toEqual([]);
    },
  );
  it('rejects within-schema capacity escalation and verifies current remote repository identity', async () => {
    h = await sharedHarness(kind);
    expect(
      (await h.request('scope_put', { ...scopeInput('bad-identity'), owner: 'foreign' })).status,
    ).toBe(403);
    expect(h.identityCalls()).toBe(1);
    expect((await h.request('scope_put', scopeInput())).status).toBe(200);
    expect(
      (
        await h.request(
          'grant_put',
          { ...grantInput('capacity'), maxConcurrent: 3 },
          tokens.contributor,
        )
      ).status,
    ).toBe(403);
    expect(h.store.listSharedGrants('shared:collaboration', 'scope')).toEqual([]);
  });
});

describe.each(['memory', 'sqlite'] as const)('%s shared HTTP error correlation bounds', (kind) => {
  it.each([
    {
      name: 'unknown shared route',
      path: '/v1/shared/not-implemented',
      method: 'GET',
      body: undefined,
      status: 404,
      code: 'NOT_FOUND',
    },
    {
      name: 'malformed JSON before handler',
      path: '/v1/shared/scopes/put',
      method: 'POST',
      body: '{',
      status: 400,
      code: 'BAD_REQUEST',
    },
    {
      name: 'unauthenticated invalid body',
      path: '/v1/shared/scopes/put',
      method: 'POST',
      body: '{}',
      status: 401,
      code: 'UNAUTHENTICATED',
    },
  ])('returns a contract-bounded correlation ID for $name', async (test) => {
    h = await sharedHarness(kind);
    for (const length of [128, 129]) {
      const correlation = 'x'.repeat(length);
      const response = await fetch(h.baseUrl + test.path, {
        method: test.method,
        headers: {
          'content-type': 'application/json',
          'x-correlation-id': correlation,
          ...(test.name === 'malformed JSON before handler'
            ? { authorization: `Bearer ${tokens.operator}` }
            : {}),
        },
        ...(test.body === undefined ? {} : { body: test.body }),
      });
      const body = (await response.json()) as { code: string; correlationId: string };
      expect(response.status).toBe(test.status);
      expect(body.code).toBe(test.code);
      expect(body.correlationId.length).toBeGreaterThanOrEqual(1);
      expect(body.correlationId.length).toBeLessThanOrEqual(128);
      if (length === 128) expect(body.correlationId).toBe(correlation);
      else expect(body.correlationId).not.toBe(correlation);
    }
    expect(h.identityCalls()).toBe(0);
    expect(h.store.getTenant('shared:collaboration')).toBeUndefined();
  });
});

describe.each(['memory', 'sqlite'] as const)('%s shared MCP error correlation bounds', (kind) => {
  it.each([
    {
      name: 'unknown tool',
      tool: 'postbox_shared_not_implemented',
      token: tokens.operator,
      version: '1.0',
      code: 'NOT_FOUND',
    },
    {
      name: 'invalid body',
      tool: 'postbox_shared_scope_put',
      token: tokens.operator,
      version: '2.0',
      code: 'BAD_REQUEST',
    },
    {
      name: 'unauthenticated body',
      tool: 'postbox_shared_scope_put',
      token: '',
      version: '1.0',
      code: 'UNAUTHENTICATED',
    },
  ])('returns a contract-bounded correlation ID for $name', async (test) => {
    h = await sharedHarness(kind);
    const client = await h.loopbackMcp(test.token);
    for (const length of [128, 129]) {
      const correlationId = 'x'.repeat(length);
      const response = await client.callTool({
        name: test.tool,
        arguments: { contractVersion: test.version, correlationId },
      });
      expect(response.isError).toBe(true);
      const content = response.content as Array<{ type: string; text: string }>;
      const body = JSON.parse(content[0]!.text) as { code: string; correlationId: string };
      expect(body.code).toBe(test.code);
      expect(body.correlationId.length).toBeGreaterThanOrEqual(1);
      expect(body.correlationId.length).toBeLessThanOrEqual(128);
      if (length === 128) expect(body.correlationId).toBe(correlationId);
      else expect(body.correlationId).not.toBe(correlationId);
    }
    expect(h.identityCalls()).toBe(0);
    expect(h.store.getTenant('shared:collaboration')).toBeUndefined();
  });
});
