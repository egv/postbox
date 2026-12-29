import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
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
import { registerPoolJoinRoutes } from '../../src/http/routes/pool-join';
import { buildServices } from '../../src/services/container';
import { FactoryOperatorService } from '../../src/services/factory-operator';
import { PoolInvitesService } from '../../src/services/pool-invites';
import { PortalAuthService, type PortalMeResponse } from '../../src/services/portal-auth';
import { MemoryStore } from '../../src/store/memory';
import {
  browser,
  deferred,
  flush,
  response,
  type FactoryResponse,
} from '../helpers/factory-browser';

const tenantId = 'shared:browser-onboarding';
const origin = 'https://factory.example';
const createdAt = '2026-12-28T10:00:00.000Z';
const automationBearer = 'browser-automation';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const existingIdentity = {
  installationId: '10',
  repositoryId: '20',
  owner: 'owner',
  repository: 'existing',
};
const newIdentity = { ...existingIdentity, repositoryId: '21', repository: 'new' };
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

async function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'factory-browser-'));
  cleanup.push(() => rmSync(root, { force: true, recursive: true }));
  const automationFile = join(root, 'automation.token');
  writeFileSync(automationFile, automationBearer, { mode: 0o600 });
  const store = new MemoryStore();
  cleanup.push(() => store.close());
  const clock = new FakeClock(new Date(createdAt));
  const operator: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    tokenHash: hash('browser-operator'),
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
    tokenHash: hash(automationBearer),
    permissions: ['watch', 'reconcile'],
  };
  const seed: SharedScopeRecord = {
    ...existingIdentity,
    tenantId,
    scopeId: 'seed',
    integrationId: 'integration',
    eligibleLabel: 'ready',
    allowedPoolIds: [],
    plannerPoolIds: [],
    requiredChecks: ['test'],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    qaStage: 'required',
    baseBranch: 'main',
    coordinationMode: 'hybrid',
    pactTimeoutSeconds: 600,
    reviewIndependence: 'distinct_user',
    verificationPolicy: { rules: [], policyVersion: 'inherited-policy' },
    revision: 1,
    createdAt,
    updatedAt: createdAt,
  };
  store.putSharedScope(seed);
  const eligibleIssue = {
    id: '30',
    number: 1,
    title: 'Ship the browser-onboarded repository',
    body: 'Acceptance: an operator can configure this repository and enroll a runner.',
    state: 'open' as const,
    labels: ['postbox'],
    pullRequest: false,
    appCreator: false,
  };
  const labels = [{ id: '1', name: 'ready', color: 'abcdef', description: null }];
  const github = {
    listInstallationRepositories: vi.fn(async () => [existingIdentity, newIdentity]),
    resolveRepository: vi.fn(async () => newIdentity),
    verifyRepository: vi.fn(async (identity: SharedRepositoryIdentity) => identity),
    listRepositoryLabels: vi.fn(async () => [...labels]),
    ensureRepositoryLabel: vi.fn(
      async (
        _identity: SharedRepositoryIdentity,
        input: { name: string },
        authorize?: () => void,
      ) => {
        authorize?.();
        const label = { id: '2', name: input.name, color: 'ededed', description: null };
        labels.push(label);
        return label;
      },
    ),
    scanEligibleIssues: vi.fn(async (identity: SharedRepositoryIdentity) => ({
      issues:
        identity.repositoryId === newIdentity.repositoryId
          ? [
              eligibleIssue,
              { ...eligibleIssue, id: '31', number: 2, state: 'closed' as const },
              { ...eligibleIssue, id: '32', number: 3, labels: [] },
              { ...eligibleIssue, id: '33', number: 4, pullRequest: true },
            ]
          : [],
    })),
    getIssue: vi.fn(async () => eligibleIssue),
    relation: vi.fn(async () => []),
    comments: vi.fn(async () => []),
    writeComment: vi.fn(async (_identity: unknown, _number: number, body: string) => ({
      id: '40',
      body,
      appCreator: true,
    })),
  };
  const shared: SharedConfiguration = {
    collaborationId: 'browser-onboarding',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 1),
    credentials: [operator, automation],
    github: github as unknown as SharedGitHubAdapter,
    verifyRepository: github.verifyRepository,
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
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    [
      {
        mode: 'team_lead',
        evaluatePlan: () => ({ kind: 'allow' }),
        evaluateEvent: () => ({ kind: 'allow' }),
      },
    ],
  );
  cleanup.push(() => services.shared!.webhooks.stop());
  let operatorStanding = true;
  const auth = new PortalAuthService({
    shared,
    store,
    clock,
    coordinatorUrl: origin,
    portal: {
      githubClientId: 'browser-client',
      githubClientSecret: 'browser-client-secret',
      sessionSigningKey: Buffer.alloc(32, 2),
      allowedOrgs: ['owner'],
    },
    fetch: async (input) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      if (path === '/login/oauth/access_token')
        return Response.json({ access_token: 'github-operator-access' });
      if (path === '/user') return Response.json({ id: 123, login: 'octocat', type: 'User' });
      if (path === '/repos/owner/existing' || path === '/repos/owner/new') {
        const identity = path.endsWith('/new') ? newIdentity : existingIdentity;
        return Response.json({
          id: Number(identity.repositoryId),
          full_name: `${identity.owner}/${identity.repository}`,
          permissions: { pull: true, push: true, admin: operatorStanding },
        });
      }
      throw new Error(`Unexpected identity request: ${path}`);
    },
  });
  const start = auth.startOAuth();
  const session = await auth.completeOAuthCallback({
    code: 'browser-code',
    state: start.state,
    cookieToken: start.cookie.split(';')[0]!.split('=')[1]!,
  });
  const pool = new PoolInvitesService({
    store,
    clock,
    shared,
    coordinatorUrl: origin,
    binaryBaseUrl: 'https://artifacts.example/releases',
    verifyGitHubIdentity: async () => ({ githubUserId: '99', githubLogin: 'runner-user' }),
  });
  const factory = new FactoryOperatorService(services, { poolInvites: pool });
  const app = buildApp(services, {
    factoryOperator: factory,
    portalAuth: auth,
    coordinatorUrl: origin,
  });
  registerPoolJoinRoutes(app, pool);
  cleanup.push(() => app.close());
  const page = await app.inject('/factory');
  expect(page.statusCode).toBe(200);
  const client = browser({ html: page.body });
  const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const identities: PortalMeResponse[] = [];
  const pending = new Set<Promise<unknown>>();
  client.fetch.mockImplementation(async (url, init) => {
    const method = init?.method === 'POST' ? 'POST' : 'GET';
    const payload = init?.body;
    requests.push({ url, method, ...(payload ? { body: JSON.parse(payload) } : {}) });
    const injected = app.inject({
      method,
      url,
      payload,
      headers: {
        cookie: session.cookie.split(';')[0]!,
        origin,
        ...init?.headers,
      },
    });
    pending.add(injected);
    try {
      const result = await injected;
      expect(result.headers['cache-control']).toContain('no-store');
      if (url === '/v1/portal/me' && result.statusCode === 200) identities.push(result.json());
      return response(result.statusCode, result.body ? result.json() : {});
    } finally {
      pending.delete(injected);
    }
  });
  async function settle() {
    do {
      await Promise.all([...pending]);
      await flush();
    } while (pending.size);
  }
  return {
    app,
    client,
    requests,
    identities,
    settle,
    store,
    seed,
    github,
    shared,
    services,
    automationFile,
    loseOperatorStanding() {
      operatorStanding = false;
      clock.advanceMs(900_000);
    },
  };
}

describe('Factory browser onboarding with injected HTTP', () => {
  it('discovers, saves, edits and creates a label before redeeming the displayed runner invite and reconciling', async () => {
    const h = await fixture();
    const { client } = h;
    await client.controller.loadMe();
    expect(client.node('factory-panel-admin').hidden).toBe(false);
    await client.node('factory-btn-discover').dispatch('click');
    await h.settle();
    expect(client.node('factory-repositories').textContent).toContain('owner/new');
    expect(client.node('factory-configured-scopes').textContent).toContain('owner/existing');
    client.node('factory-repositories').value = 'owner/new';
    await client.node('factory-repositories').dispatch('change');
    expect(client.node('factory-repo-scope').value).toBe('owner/new');
    expect(client.node('factory-eligible-label').value).toBe('postbox');
    client.node('factory-qa-stage').value = 'off';
    client.node('factory-coordination-mode').value = 'team_lead';
    client.node('factory-max-concurrent').value = '3';
    client.node('factory-required-checks').value = 'test\nlint';
    client.node('factory-scope-enabled').checked = false;
    await client.node('factory-scope-form').dispatch('submit');
    await h.settle();
    expect(h.requests.find(({ url }) => url.endsWith('/repositories/onboard'))?.body).toMatchObject(
      {
        repoScope: 'owner/new',
        expectedRevision: 0,
        settings: {
          eligibleLabel: 'postbox',
          qaStage: 'off',
          coordinationMode: 'team_lead',
          maxConcurrent: 3,
          requiredChecks: ['test', 'lint'],
          enabled: false,
        },
      },
    );
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toMatchObject({
      revision: 1,
      enabled: false,
      baseBranch: 'main',
      pactTimeoutSeconds: 600,
      acceptedDesignReceiptId: 'design',
      reviewIndependence: h.seed.reviewIndependence,
      verificationPolicy: h.seed.verificationPolicy,
    });
    expect(client.node('factory-panel-invite').hidden).toBe(false);
    expect(client.node('factory-btn-mint-invite').disabled).toBe(true);
    expect(h.github.ensureRepositoryLabel).not.toHaveBeenCalled();
    expect(client.node('factory-labels-status').textContent).toMatch(/missing/i);
    await client.node('factory-btn-create-label').dispatch('click');
    await h.settle();
    expect(h.github.ensureRepositoryLabel).toHaveBeenCalledOnce();
    expect(h.github.ensureRepositoryLabel.mock.calls[0]?.[1]).toMatchObject({ name: 'postbox' });

    client.node('factory-configured-scopes').value = 'owner/new';
    await client.node('factory-configured-scopes').dispatch('change');
    await h.settle();
    expect(client.node('factory-scope-revision').textContent).toContain('1');
    client.node('factory-max-concurrent').value = '4';
    client.node('factory-scope-enabled').checked = true;
    await client.node('factory-scope-form').dispatch('submit');
    await h.settle();
    expect(h.requests.find(({ url }) => url.endsWith('/scopes/settings'))?.body).toMatchObject({
      scopeId: 'owner/new',
      expectedRevision: 1,
      settings: { maxConcurrent: 4, enabled: true },
    });
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toMatchObject({
      revision: 2,
      enabled: true,
    });
    expect(client.node('factory-scope-revision').textContent).toContain('2');
    // The shell polls /me after onboarding, which now includes the newly admitted scope.
    await client.controller.loadMe({ background: true });
    expect(h.identities[0]!.authorizedScopeIds).toEqual(['seed']);
    expect(h.identities.at(-1)!.authorizedScopeIds).toContain('owner/new');
    expect(client.node('factory-repo-scope').value).toBe('owner/new');
    expect(client.node('factory-scope-revision').textContent).toContain('2');
    expect(client.node('factory-btn-mint-invite').disabled).toBe(false);
    await client.node('factory-btn-mint-invite').dispatch('click');
    await h.settle();
    const command = client.node('factory-join-command').value;
    expect(command).toMatch(
      /^postbox join 'https:\/\/factory\.example' --invite '[A-Za-z0-9_-]{43}'$/,
    );
    await client.node('factory-btn-copy-join').dispatch('click');
    expect(client.node('factory-join-command').select).toHaveBeenCalledOnce();
    const inviteCode = command.match(/--invite '([A-Za-z0-9_-]{43})'/)![1]!;
    const joined = await h.app.inject({
      method: 'POST',
      url: '/v1/shared/join',
      payload: {
        inviteCode,
        githubToken: 'github-runner-identity',
        hostId: 'browser-runner-host',
        hostLabel: 'Browser enrolled runner',
        providers: ['codex'],
        maxSlots: 1,
        ramAvailableMb: 4096,
      },
    });
    expect(joined.statusCode, joined.body).toBe(201);
    expect(joined.json()).toMatchObject({
      scopeId: 'owner/new',
      config: {
        roles: ['worker', 'reviewer'],
        allowedRoles: ['dev', 'reviewer', 'qa'],
        capabilities: ['qa'],
        maxSlots: 1,
      },
    });
    expect(joined.json().runnerToken).toBeTruthy();

    // Redemption adds a pool at a new scope revision. A stale browser edit must
    // remain visible until the operator explicitly reloads that revision.
    client.node('factory-max-concurrent').value = '5';
    await client.node('factory-scope-form').dispatch('submit');
    await h.settle();
    expect(client.node('factory-admin-status').textContent).toMatch(/conflict|changed|revision/i);
    expect(client.node('factory-max-concurrent').value).toBe('5');
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toMatchObject({
      revision: 3,
      maxConcurrent: 4,
    });
    await client.node('factory-btn-reload-scope').dispatch('click');
    await h.settle();
    expect(client.node('factory-scope-revision').textContent).toContain('3');
    expect(client.node('factory-max-concurrent').value).toBe('4');

    // Run the same durable automation path without a listener or a polling loop.
    h.shared.automationCredentialFile = h.automationFile;
    h.services.shared!.webhooks.request('integration');
    await h.services.shared!.webhooks.runOnce();
    expect(h.github.scanEligibleIssues).toHaveBeenCalled();
    const runs = h.store.listSharedRuns(tenantId);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      scopeId: 'owner/new',
      parentIssueId: '30',
      planningState: 'queued',
    });
    expect(h.store.getSharedScope(tenantId, 'owner/new')).toMatchObject({
      revision: 3,
      eligibleLabel: 'postbox',
      requiredChecks: ['test', 'lint'],
      qaStage: 'off',
      coordinationMode: 'team_lead',
    });
    await client.node('factory-logout-form').dispatch('submit');
    expect(client.node('factory-panel-admin').hidden).toBe(true);
    expect(client.node('factory-join-command').value).toBe('');
  });

  it('retains a minted runner command when the next identity refresh gains the onboarded scope', async () => {
    const h = await fixture();
    const { client } = h;
    await client.controller.loadMe();
    client.node('factory-repo-scope').value = 'owner/new';
    client.node('factory-coordination-mode').value = 'team_lead';
    client.node('factory-required-checks').value = 'test';
    await client.node('factory-scope-form').dispatch('submit');
    await h.settle();
    await client.node('factory-btn-mint-invite').dispatch('click');
    const command = client.node('factory-join-command').value;
    expect(command).toMatch(/^postbox join /);
    await client.controller.loadMe({ background: true });
    expect(h.identities[0]!.authorizedScopeIds).toEqual(['seed']);
    expect(h.identities.at(-1)!.authorizedScopeIds).toContain('owner/new');
    expect(client.node('factory-repo-scope').value).toBe('owner/new');
    expect(client.node('factory-scope-revision').textContent).toContain('1');
    expect(client.node('factory-join-command').value).toBe(command);
    expect(client.node('factory-invite-result').hidden).toBe(false);
  });

  it('preserves a successful save and invite controls after automatic GitHub label inspection is denied', async () => {
    const h = await fixture();
    const { client } = h;
    await client.controller.loadMe();
    h.github.listRepositoryLabels.mockRejectedValueOnce(
      new PostboxError('FORBIDDEN', 'SECRET-UPSTREAM-PERMISSION-DETAIL'),
    );
    client.node('factory-repo-scope').value = 'owner/new';
    client.node('factory-coordination-mode').value = 'team_lead';
    client.node('factory-required-checks').value = 'test';
    await client.node('factory-scope-form').dispatch('submit');
    await h.settle();
    expect(h.github.listRepositoryLabels).toHaveBeenCalledOnce();
    expect(h.store.getSharedScope(tenantId, 'owner/new')?.revision).toBe(1);
    expect(h.identities).toHaveLength(2);
    expect(h.identities.at(-1)!).toMatchObject({
      role: 'operator',
      authorizedScopeIds: expect.arrayContaining(['owner/new']),
    });
    expect(client.node('factory-panel-admin').hidden).toBe(false);
    expect(client.node('factory-repo-scope').value).toBe('owner/new');
    expect(client.node('factory-scope-revision').textContent).toContain('1');
    expect(client.node('factory-labels-status').textContent).toMatch(
      /denied|forbidden|permission/i,
    );
    expect(client.node('factory-btn-create-label').hidden).toBe(true);
    expect(client.node('factory-panel-invite').hidden).toBe(false);
    expect(client.node('factory-btn-mint-invite').disabled).toBe(false);
    expect(client.text()).not.toContain('SECRET-');
    await client.node('factory-btn-mint-invite').dispatch('click');
    expect(client.node('factory-join-command').value).toMatch(/^postbox join /);
  });

  it('rechecks identity after a denial even when an older successful identity response is pending', async () => {
    const h = await fixture();
    const { client } = h;
    await client.controller.loadMe();
    client.node('factory-repo-scope').value = 'owner/new';
    client.node('factory-coordination-mode').value = 'team_lead';
    client.node('factory-required-checks').value = 'test';
    await client.node('factory-scope-form').dispatch('submit');
    await h.settle();
    await client.node('factory-btn-mint-invite').dispatch('click');
    expect(client.node('factory-join-command').value).toMatch(/^postbox join /);

    const capturedIdentity = deferred<FactoryResponse>();
    const releaseIdentity = deferred<void>();
    const injectedFetch = client.fetch.getMockImplementation()!;
    let holdIdentity = true;
    client.fetch.mockImplementation(async (url, init) => {
      const result = await injectedFetch(url, init);
      if (url === '/v1/portal/me' && holdIdentity) {
        holdIdentity = false;
        capturedIdentity.resolve(result);
        await releaseIdentity.promise;
      }
      return result;
    });
    const background = client.controller.loadMe({ background: true });
    const oldIdentity = await capturedIdentity.promise;
    expect(oldIdentity.status).toBe(200);
    expect(await oldIdentity.json()).toMatchObject({ role: 'operator' });
    h.loseOperatorStanding();
    const denied = client.node('factory-btn-load-labels').dispatch('click');
    try {
      await h.settle();
      expect(h.requests.filter(({ url }) => url === '/v1/portal/me')).toHaveLength(3);
      await denied;
      expect(h.identities.at(-1)).toMatchObject({ role: 'contributor' });
      expect(client.node('factory-panel-admin').hidden).toBe(true);
      expect(client.node('factory-panel-invite').hidden).toBe(true);
      expect(client.node('factory-repo-scope').value).toBe('');
      expect(client.node('factory-join-command').value).toBe('');
    } finally {
      releaseIdentity.resolve();
      await Promise.all([background, denied]);
    }
    expect(client.node('factory-badge-role').textContent).toBe('contributor');
    expect(client.node('factory-panel-admin').hidden).toBe(true);
    expect(client.node('factory-join-command').value).toBe('');
  });
});
