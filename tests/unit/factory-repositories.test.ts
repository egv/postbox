import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { factoryOperatorCatalog } from '../../src/contracts/factory-operator';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedGitHubAdapter,
  SharedRepositoryIdentity,
  SharedScopeRecord,
} from '../../src/domain/shared';
import { buildApp } from '../../src/http/app';
import { createFactoryMcpBridge } from '../../src/mcp/factory-bridge';
import { buildServices } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const tenantId = 'shared:factory-repositories';
const createdAt = '2026-01-01T00:00:00.000Z';
const bearer = 'factory-repository-operator';
const contributorBearer = 'factory-repository-contributor';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const existingIdentity = {
  installationId: '10',
  repositoryId: '20',
  owner: 'owner',
  repository: 'existing',
};
const newIdentity = {
  installationId: '10',
  repositoryId: '21',
  owner: 'owner',
  repository: 'new',
};
const onboardInput = { repoScope: 'owner/new', expectedRevision: 0, requestId: 'onboard-request' };
const stores: Store[] = [];
const apps: FastifyInstance[] = [];
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.close();
  for (const store of stores.splice(0)) store.close();
});

function fixture(kind: 'memory' | 'sqlite' = 'memory') {
  const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
  stores.push(store);
  const clock = new FakeClock(new Date(createdAt));
  const operator: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    tokenHash: hash(bearer),
    userId: 'operator-user',
    poolId: null,
    scopeIds: ['seed'],
    repositories: [{ installationId: '10', repositoryId: '20' }],
    permissions: ['operator'],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 2,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const automation: SharedCredential = {
    ...operator,
    id: 'automation',
    userId: 'automation-user',
    tokenHash: hash('automation'),
    permissions: ['reconcile', 'watch'],
  };
  const contributor: SharedCredential = {
    ...operator,
    id: 'contributor',
    userId: 'contributor-user',
    tokenHash: hash(contributorBearer),
    poolId: 'pool',
    permissions: ['contribute', 'watch'],
    roles: ['worker'],
  };
  const seed: SharedScopeRecord & { strictIssueSections: boolean } = {
    ...existingIdentity,
    tenantId,
    scopeId: 'seed',
    integrationId: 'trusted-integration',
    eligibleLabel: 'ready',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: ['test'],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    qaStage: 'required',
    baseBranch: 'main',
    coordinationMode: 'hybrid',
    pactTimeoutSeconds: 600,
    reviewIndependence: 'distinct_user',
    strictIssueSections: true,
    evidenceOnlyPolicy: {
      enabled: true,
      policyVersion: '1',
      policyDigest: 'a'.repeat(64),
      allowedCategories: ['measurement'],
      requiredChecks: ['measurement'],
    },
    verificationPolicy: { rules: [], policyVersion: 'preserved-policy' },
    mailboxes: { worker: 'workers', reviewer: 'reviewers', qa: 'qa' },
    revision: 1,
    createdAt,
    updatedAt: createdAt,
  };
  store.putSharedScope(seed);
  const github = {
    listInstallationRepositories: vi.fn(async (_installationId: string) => [
      existingIdentity,
      newIdentity,
    ]),
    resolveRepository: vi.fn(
      async (_installationId: string, _owner: string, _repository: string) => newIdentity,
    ),
    listRepositoryLabels: vi.fn(async (_identity: SharedRepositoryIdentity) => [
      { id: '1', name: 'ready', color: 'abcdef', description: null },
    ]),
    ensureRepositoryLabel: vi.fn(
      async (
        _identity: SharedRepositoryIdentity,
        input: { name: string; color?: string; description?: string },
        authorize?: () => void,
      ) => {
        authorize?.();
        return {
          id: '2',
          name: input.name,
          color: input.color ?? 'ededed',
          description: input.description ?? null,
        };
      },
    ),
  };
  const shared: SharedConfiguration = {
    collaborationId: 'factory-repositories',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 1),
    credentials: [operator, automation, contributor],
    github: github as unknown as SharedGitHubAdapter,
    verifyRepository: vi.fn(async (identity) => identity),
    acceptedDesigns: [
      {
        receiptId: 'design',
        registryRevision: 1,
        enabled: true,
        authorizedScopeIds: ['seed'],
        receipt: {
          id: 'design',
          runId: 'design-run',
          taskId: 'design-task',
          attempt: 0,
          authorMemberId: 'author',
          reviewerMemberId: 'reviewer',
          reviewerUserId: 'reviewer-user',
          manifestDigest: 'a'.repeat(64),
          decision: 'SHIP',
          proofEvidenceDigest: 'b'.repeat(64),
          validatedByOperatorId: 'operator-user',
        },
      },
    ],
  };
  const services = buildServices(
    loadConfig({ POSTBOX_LISTENER_PROFILE: 'shared' }, shared),
    store,
    clock,
  );
  const factory = new FactoryOperatorService(services);
  const app = () => {
    const result = buildApp(services, { factoryOperator: factory });
    apps.push(result);
    return result;
  };
  return { store, clock, shared, operator, automation, seed, github, factory, services, app };
}

const calls = [
  ['factory_repositories_list', 'GET', '/v1/factory/repositories', {}],
  ['factory_repository_onboard', 'POST', '/v1/factory/repositories/onboard', onboardInput],
  [
    'factory_scope_settings_update',
    'POST',
    '/v1/factory/scopes/settings',
    { scopeId: 'seed', expectedRevision: 1, settings: { enabled: false } },
  ],
  [
    'factory_repository_labels_list',
    'GET',
    '/v1/factory/repositories/labels?scopeId=seed',
    { scopeId: 'seed' },
  ],
  [
    'factory_repository_label_ensure',
    'POST',
    '/v1/factory/repositories/labels/ensure',
    { scopeId: 'seed', name: 'ready' },
  ],
] as const;

describe('factory repository operator transport', () => {
  it.each(
    calls.flatMap((call) => ['service', 'http'].map((transport) => [transport, ...call] as const)),
  )(
    'denies %s %s to contributors before GitHub or storage side effects',
    async (transport, name, method, url, input) => {
      const h = fixture();
      const putScope = vi.spyOn(h.store, 'putSharedScope');
      const putGrant = vi.spyOn(h.store, 'putSharedScopeAuthorization');
      const putRequest = vi.spyOn(h.store, 'putSharedRequest');
      if (transport === 'service') {
        await expect(
          h.factory.execute(name, contributorBearer, input, 'denied'),
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      } else {
        const response = await h.app().inject({
          method,
          url,
          headers: { authorization: `Bearer ${contributorBearer}` },
          ...(method === 'POST' ? { payload: input } : {}),
        });
        expect(response.statusCode).toBe(403);
        expect(response.json()).toMatchObject({ code: 'FORBIDDEN' });
      }
      for (const fn of Object.values(h.github)) expect(fn).not.toHaveBeenCalled();
      expect(h.shared.verifyRepository).not.toHaveBeenCalled();
      expect(putScope).not.toHaveBeenCalled();
      expect(putGrant).not.toHaveBeenCalled();
      expect(putRequest).not.toHaveBeenCalled();
    },
  );

  it('lists configured disabled scopes alongside unconfigured installed repositories', async () => {
    const h = fixture();
    h.store.putSharedScope({ ...h.seed, enabled: false });
    const result = await h.factory.execute('factory_repositories_list', bearer, {}, 'list');
    expect(result.repositories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ...existingIdentity,
          repoScope: 'owner/existing',
          scopes: [expect.objectContaining({ scopeId: 'seed', enabled: false })],
        }),
        expect.objectContaining({ ...newIdentity, repoScope: 'owner/new', scopes: [] }),
      ]),
    );
    expect(h.github.listInstallationRepositories).toHaveBeenCalledWith('10');
    expect(h.github.ensureRepositoryLabel).not.toHaveBeenCalled();
  });
});

describe.each(['memory', 'sqlite'] as const)('%s factory repository mutations', (kind) => {
  it.each(['service', 'http'] as const)(
    'replays an immediate legacy upsert retry with omitted coordination defaults over %s',
    async (transport) => {
      const h = fixture(kind);
      h.operator.scopeIds.push('legacy-created');
      const input = {
        scopeId: 'legacy-created',
        ...existingIdentity,
        integrationId: h.seed.integrationId,
        eligibleLabel: h.seed.eligibleLabel,
        allowedPoolIds: h.seed.allowedPoolIds,
        plannerPoolIds: h.seed.plannerPoolIds,
        requiredChecks: h.seed.requiredChecks,
        maxConcurrent: h.seed.maxConcurrent,
        enabled: true,
        acceptedDesignReceiptId: h.seed.acceptedDesignReceiptId,
        expectedRevision: 0,
        requestId: 'legacy-create',
      };
      const app = transport === 'http' ? h.app() : undefined;
      const upsert = async (payload = input) => {
        if (!app)
          return h.factory.execute('factory_scope_upsert', bearer, payload, 'legacy-create');
        const response = await app.inject({
          method: 'POST',
          url: '/v1/factory/scopes/upsert',
          headers: { authorization: `Bearer ${bearer}`, 'x-correlation-id': 'legacy-create' },
          payload,
        });
        expect(response.statusCode).toBe(200);
        return response.json();
      };
      const write = vi.spyOn(h.store, 'putSharedScope');
      const first = await upsert();
      expect(first).toMatchObject({
        revision: 1,
        coordinationMode: 'hybrid',
        pactTimeoutSeconds: 600,
      });
      expect(await upsert()).toEqual(first);
      expect(write).toHaveBeenCalledTimes(1);
      expect(h.store.getSharedScope(tenantId, input.scopeId)).toMatchObject({ revision: 1 });
      await expect(
        h.factory.execute(
          'factory_scope_upsert',
          bearer,
          {
            ...input,
            eligibleLabel: 'different',
          },
          'legacy-create',
        ),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    },
  );

  it('keeps legacy edit replay independent of hidden stored policies', async () => {
    const h = fixture(kind);
    const { scopes } = await h.factory.execute('factory_scopes_list', bearer, {}, 'list');
    const scope = structuredClone(scopes[0]!);
    for (const key of [
      'repoScope',
      'revision',
      'createdAt',
      'updatedAt',
      'coordinationMode',
      'pactTimeoutSeconds',
    ])
      Reflect.deleteProperty(scope, key);
    const input = {
      ...scope,
      expectedRevision: 1,
      eligibleLabel: 'approved',
      requestId: 'legacy-policy-edit',
    };
    await h.factory.execute('factory_scope_upsert', bearer, input, 'legacy-policy-edit');
    const stored = h.store.getSharedScope(tenantId, 'seed')!;
    expect(stored).toMatchObject({ ...h.seed, revision: 2, eligibleLabel: 'approved' });
    const updated = {
      ...stored,
      revision: 3,
      verificationPolicy: { rules: [], policyVersion: 'new-policy' },
    };
    h.store.putSharedScope(updated);
    const write = vi.spyOn(h.store, 'putSharedScope');
    await expect(
      h.factory.execute('factory_scope_upsert', bearer, input, 'legacy-policy-edit'),
    ).resolves.toMatchObject({ scopeId: 'seed' });
    expect(write).not.toHaveBeenCalled();
    expect(h.store.getSharedScope(tenantId, 'seed')).toEqual(updated);
  });

  it('onboards a server-resolved repository and replays its original result after later edits', async () => {
    const h = fixture(kind);
    const originalCredentials = structuredClone(h.shared.credentials);
    const result = await h.factory.execute(
      'factory_repository_onboard',
      bearer,
      onboardInput,
      'onboard',
    );
    expect(result).toMatchObject({
      ...newIdentity,
      scopeId: 'owner/new',
      revision: 1,
      integrationId: 'trusted-integration',
      allowedPoolIds: ['pool'],
      plannerPoolIds: ['pool'],
      acceptedDesignReceiptId: 'design',
    });
    expect(h.store.getSharedScopeAuthorization(tenantId, result.scopeId, '10', '21')).toMatchObject(
      {
        operatorUserId: 'operator-user',
        automationCredentialId: 'automation',
        acceptedDesignReceiptId: 'design',
      },
    );
    await h.factory.execute(
      'factory_scope_settings_update',
      bearer,
      {
        scopeId: result.scopeId,
        expectedRevision: 1,
        requestId: 'later-edit',
        settings: { maxConcurrent: 3 },
      },
      'edit',
    );
    expect(
      await h.factory.execute('factory_repository_onboard', bearer, onboardInput, 'onboard'),
    ).toEqual(result);
    expect(h.store.getSharedScope(tenantId, result.scopeId)!.revision).toBe(2);
    expect(h.shared.credentials).toEqual(originalCredentials);
    expect(h.github.ensureRepositoryLabel).not.toHaveBeenCalled();
  });

  it('rolls back scope and authority when replay persistence fails, then permits a clean retry', async () => {
    const h = fixture(kind);
    const persist = vi.spyOn(h.store, 'putSharedRequest').mockImplementationOnce(() => {
      throw new Error('injected replay failure');
    });
    await expect(
      h.factory.execute('factory_repository_onboard', bearer, onboardInput, 'atomic'),
    ).rejects.toThrow();
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
    expect(h.store.getSharedScopeAuthorization(tenantId, 'owner/new', '10', '21')).toBeUndefined();
    persist.mockRestore();
    await expect(
      h.factory.execute('factory_repository_onboard', bearer, onboardInput, 'atomic'),
    ).resolves.toMatchObject({ revision: 1 });
  });

  it('rejects request ID reuse with changed settings without altering committed state', async () => {
    const h = fixture(kind);
    const input = {
      scopeId: 'seed',
      expectedRevision: 1,
      requestId: 'replay-settings',
      settings: { eligibleLabel: 'approved' },
    };
    await h.factory.execute('factory_scope_settings_update', bearer, input, 'replay');
    await expect(
      h.factory.execute(
        'factory_scope_settings_update',
        bearer,
        {
          ...input,
          settings: { eligibleLabel: 'different' },
        },
        'replay',
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(h.store.getSharedScope(tenantId, 'seed')).toMatchObject({
      eligibleLabel: 'approved',
      revision: 2,
    });
  });

  it('does not expand ordinary scope_put authority to an unconfigured repository', async () => {
    const h = fixture(kind);
    const fields = structuredClone(h.seed);
    for (const key of ['tenantId', 'revision', 'createdAt', 'updatedAt', 'mailboxes'])
      Reflect.deleteProperty(fields, key);
    await expect(
      h.services.shared!.execute('scope_put', bearer, {
        ...fields,
        ...newIdentity,
        scopeId: 'owner/new',
        expectedRevision: 0,
        contractVersion: '1.0',
        correlationId: 'ordinary-put',
        requestId: 'ordinary-put',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.shared.verifyRepository).not.toHaveBeenCalled();
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
    expect(h.store.getSharedScopeAuthorization(tenantId, 'owner/new', '10', '21')).toBeUndefined();
  });

  it('revalidates operator permission after GitHub verification before creating scope or grants', async () => {
    const h = fixture(kind);
    h.shared.verifyRepository = vi.fn(async (identity) => {
      h.operator.permissions = ['watch'];
      return identity;
    });
    await expect(
      h.factory.execute('factory_repository_onboard', bearer, onboardInput, 'revoked'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.shared.verifyRepository).toHaveBeenCalled();
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
    expect(h.store.getSharedScopeAuthorization(tenantId, 'owner/new', '10', '21')).toBeUndefined();
  });

  it('merges settings while preserving hidden policies and rejects stale revisions', async () => {
    const h = fixture(kind);
    const input = {
      scopeId: 'seed',
      expectedRevision: 1,
      requestId: 'settings-request',
      settings: { eligibleLabel: 'approved', maxConcurrent: 3 },
    };
    const result = await h.factory.execute(
      'factory_scope_settings_update',
      bearer,
      input,
      'settings',
    );
    expect(result).toMatchObject({ revision: 2, eligibleLabel: 'approved', maxConcurrent: 3 });
    expect(h.store.getSharedScope(tenantId, 'seed')).toMatchObject({
      ...h.seed,
      revision: 2,
      eligibleLabel: 'approved',
      maxConcurrent: 3,
    });
    await expect(
      h.factory.execute(
        'factory_scope_settings_update',
        bearer,
        { ...input, requestId: 'stale-request' },
        'settings',
      ),
    ).rejects.toMatchObject({ code: 'STALE_REVISION' });
    await h.factory.execute(
      'factory_scope_settings_update',
      bearer,
      {
        scopeId: 'seed',
        expectedRevision: 2,
        requestId: 'new-settings',
        settings: { enabled: false },
      },
      'later',
    );
    expect(
      await h.factory.execute('factory_scope_settings_update', bearer, input, 'settings'),
    ).toEqual(result);
    expect(h.store.getSharedScope(tenantId, 'seed')).toMatchObject({ enabled: false, revision: 3 });
  });
});

describe('factory repository transport parity and explicit labels', () => {
  it('preserves atomic rollback, original replay results, stale revisions and hidden policies over HTTP', async () => {
    const h = fixture('sqlite');
    const app = h.app();
    const post = (url: string, payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url,
        payload,
        headers: { authorization: `Bearer ${bearer}`, 'x-correlation-id': 'http-operation' },
      });
    const persist = vi.spyOn(h.store, 'putSharedRequest').mockImplementationOnce(() => {
      throw new Error('injected replay failure');
    });
    const failed = await post('/v1/factory/repositories/onboard', onboardInput);
    expect(failed.statusCode).toBe(500);
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
    expect(h.store.getSharedScopeAuthorization(tenantId, 'owner/new', '10', '21')).toBeUndefined();
    persist.mockRestore();
    const created = await post('/v1/factory/repositories/onboard', onboardInput);
    expect(created.statusCode).toBe(200);
    const input = {
      scopeId: 'owner/new',
      expectedRevision: 1,
      requestId: 'http-edit',
      settings: { eligibleLabel: 'approved' },
    };
    const edited = await post('/v1/factory/scopes/settings', input);
    expect(edited.statusCode).toBe(200);
    expect((await post('/v1/factory/repositories/onboard', onboardInput)).json()).toEqual(
      created.json(),
    );
    const stale = await post('/v1/factory/scopes/settings', { ...input, requestId: 'http-stale' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'STALE_REVISION' });
    expect((await post('/v1/factory/scopes/settings', input)).json()).toEqual(edited.json());
    const seedEdit = await post('/v1/factory/scopes/settings', {
      scopeId: 'seed',
      expectedRevision: 1,
      settings: { enabled: false },
    });
    expect(seedEdit.statusCode).toBe(200);
    expect(h.store.getSharedScope(tenantId, 'seed')).toMatchObject({
      ...h.seed,
      revision: 2,
      enabled: false,
    });
  });

  it('publishes the new catalog through MCP and forwards contributor denials to the same HTTP service', async () => {
    const h = fixture();
    const app = h.app();
    const directory = await mkdtemp(join(realpathSync(tmpdir()), 'factory-repository-mcp-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const credentialFile = join(directory, 'operator');
    await writeFile(credentialFile, contributorBearer, { mode: 0o600 });
    const fetch = vi.fn(async (url: URL | string | Request, init?: RequestInit) => {
      const target = new URL(String(url));
      const response = await app.inject({
        method: init?.method === 'POST' ? 'POST' : 'GET',
        url: target.pathname + target.search,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
      });
      return new Response(response.body, {
        status: response.statusCode,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetch);
    const server = createFactoryMcpBridge({
      coordinatorUrl: new URL('https://coordinator.example'),
      credentialFile,
    });
    const client = new Client({ name: 'factory-repositories-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    cleanup.push(async () => {
      await client.close();
      await server.close();
    });
    const catalog = await client.listTools();
    expect(catalog.tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(calls.map(([name]) => name)),
    );
    for (const [name, , , input] of calls) {
      const reply = await client.callTool({ name, arguments: input });
      expect(reply.isError).toBe(true);
      expect(reply.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: expect.stringContaining('FORBIDDEN') }),
        ]),
      );
    }
    expect(fetch).toHaveBeenCalledTimes(calls.length);
    for (const fn of Object.values(h.github)) expect(fn).not.toHaveBeenCalled();
  });

  it('inspects labels without writes and creates only an explicitly requested label', async () => {
    const h = fixture();
    const listed = await h.factory.execute(
      'factory_repository_labels_list',
      bearer,
      { scopeId: 'seed' },
      'labels',
    );
    expect(listed.labels).toEqual([{ id: '1', name: 'ready', color: 'abcdef', description: null }]);
    expect(h.github.ensureRepositoryLabel).not.toHaveBeenCalled();
    const result = await h.factory.execute(
      'factory_repository_label_ensure',
      bearer,
      { scopeId: 'seed', name: 'Approved', color: 'abcdef', description: 'Operator requested' },
      'label-create',
    );
    expect(result).toEqual({
      id: '2',
      name: 'Approved',
      color: 'abcdef',
      description: 'Operator requested',
    });
    expect(h.github.ensureRepositoryLabel).toHaveBeenCalledTimes(1);
    expect(h.github.ensureRepositoryLabel.mock.calls[0]![1]).toEqual({
      name: 'Approved',
      color: 'abcdef',
      description: 'Operator requested',
    });
    expect(h.store.getSharedScope(tenantId, 'seed')).toEqual(h.seed);
  });

  it('rechecks authority at the label write boundary after upstream reads', async () => {
    const h = fixture();
    let writes = 0;
    h.github.ensureRepositoryLabel.mockImplementationOnce(async (_scope, input, authorize) => {
      h.operator.permissions = ['watch'];
      authorize?.();
      writes++;
      return { id: '2', name: input.name, color: 'ededed', description: null };
    });
    await expect(
      h.factory.execute(
        'factory_repository_label_ensure',
        bearer,
        { scopeId: 'seed', name: 'approved' },
        'label-revoked',
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(writes).toBe(0);
  });

  it('preserves hidden policies through legacy factory upsert and enforces disabled-scope revisions', async () => {
    const h = fixture();
    const listed = await h.factory.execute('factory_scopes_list', bearer, {}, 'legacy-list');
    const scope = structuredClone(listed.scopes[0]!);
    for (const key of ['repoScope', 'revision', 'createdAt', 'updatedAt'])
      Reflect.deleteProperty(scope, key);
    await h.factory.execute(
      'factory_scope_upsert',
      bearer,
      {
        ...scope,
        expectedRevision: 1,
        eligibleLabel: 'approved',
        requestId: 'legacy-edit',
      },
      'legacy-edit',
    );
    expect(h.store.getSharedScope(tenantId, 'seed')).toMatchObject({
      ...h.seed,
      revision: 2,
      eligibleLabel: 'approved',
    });
    await expect(
      h.factory.execute(
        'factory_scope_upsert',
        bearer,
        {
          ...scope,
          expectedRevision: 1,
          eligibleLabel: 'stale-edit',
          requestId: 'legacy-stale',
        },
        'legacy-stale',
      ),
    ).rejects.toMatchObject({ code: 'STALE_REVISION' });
    await h.factory.execute(
      'factory_scope_disable',
      bearer,
      { scopeId: 'seed', expectedRevision: 2 },
      'disable',
    );
    await expect(
      h.factory.execute(
        'factory_scope_disable',
        bearer,
        { scopeId: 'seed', expectedRevision: 1 },
        'stale-disable',
      ),
    ).rejects.toMatchObject({ code: 'STALE_REVISION' });
  });

  it('refuses authority and hidden-policy fields supplied to onboarding or editable settings', async () => {
    const h = fixture();
    await expect(
      h.factory.execute(
        'factory_repository_onboard',
        bearer,
        { ...onboardInput, installationId: '999', acceptedDesignReceiptId: 'attacker' },
        'closed',
      ),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      h.factory.execute(
        'factory_scope_settings_update',
        bearer,
        {
          scopeId: 'seed',
          expectedRevision: 1,
          settings: { reviewIndependence: 'distinct_member' },
        },
        'closed',
      ),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    for (const fn of Object.values(h.github)) expect(fn).not.toHaveBeenCalled();
    expect(h.store.listSharedScopes(tenantId)).toEqual([h.seed]);
  });
});

describe('server-only authenticated factory operator seam', () => {
  it('uses a current operator session for repository listing, onboarding and settings without a bearer', async () => {
    const h = fixture();
    const authenticate = vi.fn(() => structuredClone(h.operator));
    const listed = await h.factory.executeAuthenticatedOperator(
      'factory_repositories_list',
      authenticate,
      {},
      'session-list',
    );
    expect(listed.repositories.map(({ repoScope }) => repoScope)).toEqual([
      'owner/existing',
      'owner/new',
    ]);
    const scope = await h.factory.executeAuthenticatedOperator(
      'factory_repository_onboard',
      authenticate,
      onboardInput,
      'session-onboard',
    );
    expect(scope).toMatchObject({ scopeId: 'owner/new', revision: 1 });
    await expect(
      h.factory.executeAuthenticatedOperator(
        'factory_scope_settings_update',
        authenticate,
        {
          scopeId: scope.scopeId,
          expectedRevision: 1,
          settings: { maxConcurrent: 3 },
        },
        'session-settings',
      ),
    ).resolves.toMatchObject({ maxConcurrent: 3, revision: 2 });
    expect(authenticate.mock.calls.length).toBeGreaterThan(3);
  });

  it('rejects fabricated operator permissions for a current contributor before side effects', async () => {
    const h = fixture();
    const contributor = h.shared.credentials.find(({ id }) => id === 'contributor')!;
    const asserted: SharedCredential = { ...contributor, permissions: ['operator'] };
    const putScope = vi.spyOn(h.store, 'putSharedScope');
    const putGrant = vi.spyOn(h.store, 'putSharedScopeAuthorization');
    const putRequest = vi.spyOn(h.store, 'putSharedRequest');
    await expect(
      h.factory.executeAuthenticatedOperator(
        'factory_repository_onboard',
        () => asserted,
        onboardInput,
        'fabricated-session',
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const fn of Object.values(h.github)) expect(fn).not.toHaveBeenCalled();
    expect(h.shared.verifyRepository).not.toHaveBeenCalled();
    expect(putScope).not.toHaveBeenCalled();
    expect(putGrant).not.toHaveBeenCalled();
    expect(putRequest).not.toHaveBeenCalled();
  });

  it('rejects an in-place authenticated subject change during GitHub verification', async () => {
    const h = fixture('sqlite');
    h.shared.verifyRepository = vi.fn(async (identity) => {
      h.operator.userId = 'different-operator';
      return identity;
    });
    await expect(
      h.factory.executeAuthenticatedOperator(
        'factory_repository_onboard',
        () => h.operator,
        onboardInput,
        'changed-subject',
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.shared.verifyRepository).toHaveBeenCalled();
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
    expect(h.store.getSharedScopeAuthorization(tenantId, 'owner/new', '10', '21')).toBeUndefined();
  });

  it('honors session revocation from the authentication callback after GitHub verification', async () => {
    const h = fixture('sqlite');
    let active = true;
    const authenticate = () => {
      if (!active) throw new PostboxError('FORBIDDEN', 'portal session was revoked');
      return h.operator;
    };
    h.shared.verifyRepository = vi.fn(async (identity) => {
      active = false;
      return identity;
    });
    const putScope = vi.spyOn(h.store, 'putSharedScope');
    const putRequest = vi.spyOn(h.store, 'putSharedRequest');
    await expect(
      h.factory.executeAuthenticatedOperator(
        'factory_scope_settings_update',
        authenticate,
        {
          scopeId: 'seed',
          expectedRevision: 1,
          settings: { eligibleLabel: 'approved' },
        },
        'revoked-session',
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.shared.verifyRepository).toHaveBeenCalled();
    expect(putScope).not.toHaveBeenCalled();
    expect(putRequest).not.toHaveBeenCalled();
    expect(h.store.getSharedScope(tenantId, 'seed')).toEqual(h.seed);
  });

  it('keeps authenticated identity outside the HTTP and MCP catalog', async () => {
    const h = fixture();
    expect(
      factoryOperatorCatalog.some(({ name }) => (name as string).includes('authenticated')),
    ).toBe(false);
    for (const [name] of calls) {
      const schema = factoryOperatorCatalog.find((tool) => tool.name === name)!.inputSchema;
      const properties = schema.properties as Record<string, unknown>;
      for (const key of ['authenticate', 'credential', 'principal', 'operator', 'userId'])
        expect(properties).not.toHaveProperty(key);
    }
    const response = await h.app().inject({
      method: 'POST',
      url: '/v1/factory/repositories/onboard',
      headers: { authorization: `Bearer ${bearer}` },
      payload: {
        ...onboardInput,
        principal: { userId: h.operator.userId, permissions: ['operator'] },
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'BAD_REQUEST' });
    for (const fn of Object.values(h.github)) expect(fn).not.toHaveBeenCalled();
  });
});

describe('factory repository asynchronous input and coordinator snapshots', () => {
  it('snapshots caller settings before held repository discovery and replays the original request', async () => {
    const h = fixture('sqlite');
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.github.resolveRepository.mockImplementationOnce(async () => {
      entered();
      await held;
      return newIdentity;
    });
    const input = { ...onboardInput, settings: { eligibleLabel: 'approved' } };
    const original = structuredClone(input);
    const pending = h.factory.executeAuthenticatedOperator(
      'factory_repository_onboard',
      () => h.operator,
      input,
      'held-discovery',
    );
    await started;
    input.settings.eligibleLabel = 'changed-after-validation';
    input.repoScope = 'owner/changed-after-validation';
    release();
    const result = await pending;
    expect(result).toMatchObject({
      scopeId: 'owner/new',
      repoScope: 'owner/new',
      eligibleLabel: 'approved',
      revision: 1,
    });
    expect(h.github.resolveRepository).toHaveBeenCalledWith('10', 'owner', 'new');
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toMatchObject({
      eligibleLabel: 'approved',
      revision: 1,
    });
    expect(
      await h.factory.executeAuthenticatedOperator(
        'factory_repository_onboard',
        () => h.operator,
        original,
        'held-discovery',
      ),
    ).toEqual(result);
    expect(h.github.resolveRepository).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['seed revision', 'CONFLICT'],
    ['pool defaults', 'CONFLICT'],
    ['accepted design', 'DESIGN_NOT_ACCEPTED'],
    ['automation credential', 'CONFLICT'],
  ] as const)(
    'revalidates %s after GitHub verification before scope, grant or replay commit',
    async (change, code) => {
      const h = fixture('sqlite');
      const putGrant = vi.spyOn(h.store, 'putSharedScopeAuthorization');
      const putRequest = vi.spyOn(h.store, 'putSharedRequest');
      h.shared.verifyRepository = vi.fn(async (identity) => {
        if (change === 'seed revision') h.store.putSharedScope({ ...h.seed, revision: 2 });
        if (change === 'pool defaults')
          h.store.putSharedScope({ ...h.seed, allowedPoolIds: ['pool', 'new-pool'] });
        if (change === 'accepted design') h.shared.acceptedDesigns![0]!.enabled = false;
        if (change === 'automation credential') h.automation.revokedAt = createdAt;
        return identity;
      });
      await expect(
        h.factory.execute('factory_repository_onboard', bearer, onboardInput, 'changed-defaults'),
      ).rejects.toMatchObject({ code });
      expect(h.shared.verifyRepository).toHaveBeenCalled();
      expect(h.store.getSharedScope(tenantId, 'owner/new')).toBeUndefined();
      expect(
        h.store.getSharedScopeAuthorization(tenantId, 'owner/new', '10', '21'),
      ).toBeUndefined();
      expect(putGrant).not.toHaveBeenCalled();
      expect(putRequest).not.toHaveBeenCalled();
    },
  );

  it('keeps a configured disabled scope visible when installation discovery omits it', async () => {
    const h = fixture();
    h.store.putSharedScope({ ...h.seed, enabled: false });
    h.github.listInstallationRepositories.mockResolvedValueOnce([newIdentity]);
    const result = await h.factory.execute(
      'factory_repositories_list',
      bearer,
      {},
      'omitted-scope',
    );
    expect(result.repositories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ...existingIdentity,
          repoScope: 'owner/existing',
          scopes: [expect.objectContaining({ scopeId: 'seed', enabled: false })],
        }),
        expect.objectContaining({ ...newIdentity, repoScope: 'owner/new', scopes: [] }),
      ]),
    );
  });
});
