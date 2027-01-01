import { describe, expect, it, vi } from 'vitest';
import { FACTORY_PORTAL_VIEWS_HTML } from '../../src/http/routes/factory-portal-views';
import {
  browser,
  deferred,
  flush,
  operatorIdentity,
  response,
  type FactoryResponse,
} from '../helpers/factory-browser';

const prefix = '/v1/portal/factory';
const scope = {
  scopeId: 'seed',
  repoScope: 'owner/existing',
  integrationId: 'integration',
  installationId: '10',
  repositoryId: '20',
  owner: 'owner',
  repository: 'existing',
  eligibleLabel: 'ready',
  allowedPoolIds: ['pool'],
  plannerPoolIds: ['pool'],
  requiredChecks: ['test', 'lint'],
  maxConcurrent: 2,
  enabled: false,
  acceptedDesignReceiptId: 'design',
  qaStage: 'off',
  coordinationMode: 'team_lead',
  baseBranch: 'main',
  pactTimeoutSeconds: 700,
  revision: 7,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const addedScope = {
  ...scope,
  scopeId: 'owner/new',
  repoScope: 'owner/new',
  repository: 'new',
  repositoryId: '21',
  eligibleLabel: 'postbox',
  requiredChecks: [],
  maxConcurrent: 1,
  enabled: true,
  qaStage: 'required',
  coordinationMode: 'hybrid',
  revision: 1,
};
const expandedIdentity = {
  ...operatorIdentity,
  authorizedScopeIds: [...operatorIdentity.authorizedScopeIds, addedScope.scopeId],
  scopes: [
    ...operatorIdentity.scopes,
    {
      scopeId: addedScope.scopeId,
      owner: addedScope.owner,
      repository: addedScope.repository,
      permission: 'admin',
    },
  ],
};
const repositories = [scope, addedScope].map((candidate) => ({
  installationId: candidate.installationId,
  repositoryId: candidate.repositoryId,
  owner: candidate.owner,
  repository: candidate.repository,
  repoScope: candidate.repoScope,
  scopes: candidate === scope ? [scope] : [],
}));
const inviteCode = 'a'.repeat(43);
const joinCommand = `postbox join 'https://coordinator.example' --invite '${inviteCode}'`;
const invite = {
  inviteCode,
  inviteUrl: `https://coordinator.example/join/${inviteCode}`,
  installCommand: 'DO-NOT-DISPLAY-INSTALL-COMMAND',
  joinCommand,
  invite: {
    inviteId: 'invite-1',
    scopeId: addedScope.scopeId,
    repoScope: addedScope.repoScope,
    allowedRoles: ['dev', 'reviewer', 'qa'],
    maxSlotsCeiling: 1,
    maxUses: 1,
    usedCount: 0,
    expiresAt: '2026-12-26T10:00:00.000Z',
    createdAt: '2026-12-25T10:00:00.000Z',
    createdByActorId: 'operator',
    revokedAt: null,
    status: 'active',
  },
};

function fixture(options: Parameters<typeof browser>[0] = {}) {
  const client = browser(options);
  client.replies.set(prefix + '/repositories', async () => response(200, { repositories }));
  client.replies.set(prefix + '/scopes', async () => response(200, { scopes: [scope] }));
  client.replies.set(prefix + '/repositories/onboard', async () => response(200, addedScope));
  client.replies.set(prefix + '/scopes/settings', async () =>
    response(200, { ...scope, revision: 8 }),
  );
  for (const candidate of [scope, addedScope])
    client.replies.set(
      prefix + '/repositories/labels?scopeId=' + encodeURIComponent(candidate.scopeId),
      async () => response(200, { labels: [] }),
    );
  client.replies.set(prefix + '/repositories/labels/ensure', async () =>
    response(200, { id: '1', name: 'postbox', color: 'ededed', description: null }),
  );
  client.replies.set(prefix + '/invites/create', async () => response(200, invite));
  return client;
}

type Client = ReturnType<typeof fixture>;

function mutations(client: Client) {
  return client.fetch.mock.calls.filter(([, init]) => init?.method === 'POST');
}

async function selectExisting(client: Client) {
  await client.controller.loadMe();
  await client.node('factory-btn-load-scopes').dispatch('click');
  client.node('factory-configured-scopes').value = scope.scopeId;
  await client.node('factory-configured-scopes').dispatch('change');
  await flush();
}

async function addRepository(client: Client) {
  await client.controller.loadMe();
  client.node('factory-repo-scope').value = addedScope.repoScope;
  await client.node('factory-scope-form').dispatch('submit');
  await flush();
}

describe('Factory administration controller', () => {
  it('preserves the saved selection, draft and minted command when onboarding expands operator access', async () => {
    const client = fixture();
    await addRepository(client);
    await client.node('factory-btn-mint-invite').dispatch('click');
    client.node('factory-required-checks').value = 'unsaved-check';
    client.replies.set('/v1/portal/me', async () => response(200, expandedIdentity));
    await client.controller.loadMe({ background: true });
    expect(client.node('factory-configured-scopes').value).toBe(addedScope.scopeId);
    expect(client.node('factory-repo-scope').value).toBe(addedScope.repoScope);
    expect(client.node('factory-scope-revision').textContent).toBe('Revision 1');
    expect(client.node('factory-required-checks').value).toBe('unsaved-check');
    expect(client.node('factory-join-command').value).toBe(joinCommand);
    expect(client.node('factory-panel-invite').hidden).toBe(false);
  });

  it('keeps a successful save and invite controls when automatic label inspection is denied', async () => {
    const client = fixture();
    client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
      response(403, { code: 'FORBIDDEN', message: 'SECRET-GITHUB-PERMISSION' }),
    );
    await addRepository(client);
    await flush();
    expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(2);
    expect(client.node('factory-panel-admin').hidden).toBe(false);
    expect(client.node('factory-repo-scope').value).toBe(addedScope.repoScope);
    expect(client.node('factory-scope-revision').textContent).toBe('Revision 1');
    expect(client.node('factory-btn-mint-invite').disabled).toBe(false);
    expect(client.node('factory-labels-status').textContent).toMatch(
      /denied|permission|forbidden|cannot|unavailable/i,
    );
    expect(client.text()).not.toContain('SECRET-');
  });

  it.each(['response', 'json'] as const)(
    'retains a pending mint %s when onboarding expands operator access',
    async (stage) => {
      const client = fixture();
      await addRepository(client);
      const pendingResponse = deferred<FactoryResponse>();
      const pendingJson = deferred<unknown>();
      client.replies.set(prefix + '/invites/create', async () =>
        stage === 'response'
          ? pendingResponse.promise
          : { ...response(200), json: () => pendingJson.promise },
      );
      const minting = client.node('factory-btn-mint-invite').dispatch('click');
      await flush();
      client.replies.set('/v1/portal/me', async () => response(200, expandedIdentity));
      await client.controller.loadMe({ background: true });
      expect(client.node('factory-btn-mint-invite').disabled).toBe(true);
      expect(client.node('factory-invite-status').textContent).toMatch(/minting/i);
      pendingResponse.resolve(response(200, invite));
      pendingJson.resolve(invite);
      await minting;
      expect(client.node('factory-repo-scope').value).toBe(addedScope.repoScope);
      expect(client.node('factory-join-command').value).toBe(joinCommand);
      expect(client.node('factory-btn-mint-invite').disabled).toBe(false);
    },
  );

  it('retains the editor and invite when existing repository permission increases', async () => {
    const client = fixture();
    client.replies.set('/v1/portal/me', async () =>
      response(200, {
        ...operatorIdentity,
        scopes: operatorIdentity.scopes.map((entry) => ({ ...entry, permission: 'push' })),
      }),
    );
    await addRepository(client);
    await client.node('factory-btn-mint-invite').dispatch('click');
    client.replies.set('/v1/portal/me', async () => response(200, operatorIdentity));
    await client.controller.loadMe({ background: true });
    expect(client.node('factory-repo-scope').value).toBe(addedScope.repoScope);
    expect(client.node('factory-join-command').value).toBe(joinCommand);
  });

  it.each([
    { change: 'user ID', next: { ...expandedIdentity, githubUserId: 'other-user' } },
    { change: 'login', next: { ...expandedIdentity, githubLogin: 'different-operator' } },
    {
      change: 'existing permission',
      next: {
        ...expandedIdentity,
        scopes: expandedIdentity.scopes.map((entry) => ({ ...entry, permission: 'read' })),
      },
    },
    {
      change: 'existing repository identity',
      next: {
        ...expandedIdentity,
        scopes: expandedIdentity.scopes.map((entry) => ({ ...entry, owner: 'different-owner' })),
      },
    },
  ])('clears administration on changed $change even if scope IDs expand', async ({ next }) => {
    const client = fixture();
    await addRepository(client);
    await client.node('factory-btn-mint-invite').dispatch('click');
    client.replies.set('/v1/portal/me', async () => response(200, next));
    await client.controller.loadMe({ background: true });
    expect(client.node('factory-panel-invite').hidden).toBe(true);
    expect(client.node('factory-join-command').value).toBe('');
    expect(client.node('factory-repo-scope').value).toBe('');
  });

  it.each([
    {
      operation: 'onboard',
      path: '/repositories/onboard',
      action: 'scope-form',
      event: 'submit',
      status: 'admin-status',
    },
    {
      operation: 'settings',
      path: '/scopes/settings',
      action: 'scope-form',
      event: 'submit',
      status: 'admin-status',
    },
    {
      operation: 'discovery',
      path: '/repositories',
      action: 'btn-discover',
      event: 'click',
      status: 'discovery-status',
    },
    {
      operation: 'labels',
      path: '/repositories/labels?scopeId=owner%2Fnew',
      action: 'btn-load-labels',
      event: 'click',
      status: 'labels-status',
    },
    {
      operation: 'label creation',
      path: '/repositories/labels/ensure',
      action: 'btn-create-label',
      event: 'click',
      status: 'labels-status',
    },
    {
      operation: 'mint',
      path: '/invites/create',
      action: 'btn-mint-invite',
      event: 'click',
      status: 'invite-status',
    },
  ])(
    'preserves operator state and reports a $operation denial after a valid identity recheck',
    async ({ operation, path, action, event, status }) => {
      const client = fixture();
      if (operation === 'onboard') {
        await client.controller.loadMe();
        client.node('factory-repo-scope').value = addedScope.repoScope;
      } else {
        await addRepository(client);
        await client.node('factory-btn-mint-invite').dispatch('click');
        client.replies.set(prefix + '/scopes', async () =>
          response(200, { scopes: [scope, addedScope] }),
        );
      }
      client.node('factory-required-checks').value = 'unsaved-check';
      client.replies.set(prefix + path, async () =>
        response(403, {
          code:
            operation === 'onboard' || operation === 'settings'
              ? 'DESIGN_NOT_ACCEPTED'
              : 'FORBIDDEN',
          message: 'SECRET-UPSTREAM-DETAIL',
        }),
      );
      await client.node('factory-' + action).dispatch(event);
      await flush();
      expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(2);
      expect(client.node('factory-panel-admin').hidden).toBe(false);
      expect(client.node('factory-badge-login').textContent).toBe(operatorIdentity.githubLogin);
      expect(client.node('factory-repo-scope').value).toBe(addedScope.repoScope);
      expect(client.node('factory-required-checks').value).toBe('unsaved-check');
      expect(client.node('factory-' + status).textContent).toMatch(
        /denied|permission|forbidden|cannot|unavailable|design/i,
      );
      if (['discovery', 'labels', 'label creation'].includes(operation))
        expect(client.node('factory-join-command').value).toBe(joinCommand);
      expect(client.text()).not.toContain('SECRET-');
    },
  );

  it.each([401, 403, 'role-loss', 'scope-loss'] as const)(
    'clears administration when a denial identity recheck confirms %s',
    async (transition) => {
      const client = fixture();
      await addRepository(client);
      await client.node('factory-btn-mint-invite').dispatch('click');
      client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
        response(403),
      );
      client.replies.set('/v1/portal/me', async () =>
        response(typeof transition === 'number' ? transition : 200, {
          ...operatorIdentity,
          ...(transition === 'role-loss' ? { role: 'contributor' } : {}),
          ...(transition === 'scope-loss' ? { scopes: [], authorizedScopeIds: [] } : {}),
        }),
      );
      await client.node('factory-btn-load-labels').dispatch('click');
      expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(2);
      expect(client.node('factory-panel-invite').hidden).toBe(true);
      expect(client.node('factory-join-command').value).toBe('');
      expect(client.node('factory-repo-scope').value).toBe('');
      if (transition !== 'scope-loss') expect(client.node('factory-panel-admin').hidden).toBe(true);
    },
  );

  it.each([503, 'offline'] as const)(
    'retains a denied-operation draft when the identity recheck is unavailable: %s',
    async (failure) => {
      const client = fixture();
      await addRepository(client);
      await client.node('factory-btn-mint-invite').dispatch('click');
      client.node('factory-required-checks').value = 'unsaved-check';
      client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
        response(403),
      );
      client.replies.set('/v1/portal/me', async () => {
        if (failure === 'offline') throw new Error('SECRET-IDENTITY-ERROR');
        return response(failure);
      });
      await client.node('factory-btn-load-labels').dispatch('click');
      expect(client.node('factory-repo-scope').value).toBe(addedScope.repoScope);
      expect(client.node('factory-required-checks').value).toBe('unsaved-check');
      expect(client.node('factory-join-command').value).toBe(joinCommand);
      expect(client.node('factory-labels-status').textContent).toMatch(
        /denied|permission|forbidden|cannot|unavailable/i,
      );
      expect(client.text()).not.toContain('SECRET-');
    },
  );

  it.each(['logout', 'selection'] as const)(
    'does not restore stale administration feedback after a denial recheck and %s',
    async (transition) => {
      const client = fixture();
      await addRepository(client);
      const identity = deferred<FactoryResponse>();
      client.replies.set('/v1/portal/me', () => identity.promise);
      client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
        response(403),
      );
      const checking = client.node('factory-btn-load-labels').dispatch('click');
      await flush();
      expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(2);
      if (transition === 'logout') await client.node('factory-logout-form').dispatch('submit');
      else await client.node('factory-btn-new-scope').dispatch('click');
      identity.resolve(response(200, expandedIdentity));
      await checking;
      await flush();
      expect(client.node('factory-repo-scope').value).toBe('');
      expect(client.node('factory-join-command').value).toBe('');
      expect(client.node('factory-labels-status').textContent).toBe('');
      if (transition === 'logout') expect(client.node('factory-panel-admin').hidden).toBe(true);
    },
  );

  it.each([401, 403, 'role-loss'] as const)(
    'rechecks identity after a denial instead of accepting an older successful background read: %s',
    async (loss) => {
      const client = fixture();
      await addRepository(client);
      await client.node('factory-btn-mint-invite').dispatch('click');
      const oldIdentity = deferred<FactoryResponse>();
      client.replies.set('/v1/portal/me', () => oldIdentity.promise);
      const background = client.controller.loadMe({ background: true });
      client.replies.set('/v1/portal/me', async () =>
        loss === 'role-loss'
          ? response(200, { ...operatorIdentity, role: 'contributor' })
          : response(loss),
      );
      client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
        response(403),
      );
      const denied = client.node('factory-btn-load-labels').dispatch('click');
      await flush();
      expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(3);
      await denied;
      expect(client.node('factory-panel-admin').hidden).toBe(true);
      expect(client.node('factory-join-command').value).toBe('');
      oldIdentity.resolve(response(200, operatorIdentity));
      await background;
      expect(client.node('factory-badge-role').textContent).toBe(
        loss === 'role-loss' ? 'contributor' : '',
      );
      expect(client.node('factory-panel-admin').hidden).toBe(true);
      expect(client.node('factory-repo-scope').value).toBe('');
      expect(client.node('factory-join-command').value).toBe('');
    },
  );

  it.each(
    (['response', 'json'] as const).flatMap((stage) =>
      (['before', 'after'] as const).map((oldCompletes) => ({ stage, oldCompletes })),
    ),
  )(
    'ignores old identity $stage completing $oldCompletes the post-denial check',
    async ({ stage, oldCompletes }) => {
      const client = fixture();
      await addRepository(client);
      await client.node('factory-btn-mint-invite').dispatch('click');
      const oldIdentity = deferred<FactoryResponse>();
      const oldJson = deferred<unknown>();
      client.replies.set('/v1/portal/me', async () =>
        stage === 'response'
          ? oldIdentity.promise
          : { ...response(200), json: () => oldJson.promise },
      );
      const background = client.controller.loadMe({ background: true });
      await flush();
      const freshIdentity = deferred<FactoryResponse>();
      client.replies.set('/v1/portal/me', () => freshIdentity.promise);
      client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
        response(403),
      );
      const denied = client.node('factory-btn-load-labels').dispatch('click');
      await flush();
      expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(3);
      const completeOld = async () => {
        oldIdentity.resolve(response(200, operatorIdentity));
        oldJson.resolve(operatorIdentity);
        await background;
      };
      let joined: Promise<void> | undefined;
      if (oldCompletes === 'before') {
        await completeOld();
        joined = client.controller.loadMe({ background: true });
        expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(3);
      }
      freshIdentity.resolve(response(200, { ...operatorIdentity, role: 'contributor' }));
      await Promise.all([denied, joined]);
      expect(client.node('factory-panel-admin').hidden).toBe(true);
      expect(client.node('factory-join-command').value).toBe('');
      if (oldCompletes === 'after') await completeOld();
      expect(client.node('factory-badge-role').textContent).toBe('contributor');
      expect(client.node('factory-panel-admin').hidden).toBe(true);
      expect(client.node('factory-repo-scope').value).toBe('');
      expect(client.node('factory-join-command').value).toBe('');
    },
  );

  it('preserves a denied-operation draft when its fresh identity check fails', async () => {
    const client = fixture();
    await addRepository(client);
    await client.node('factory-btn-mint-invite').dispatch('click');
    client.node('factory-required-checks').value = 'unsaved-check';
    const identity = deferred<FactoryResponse>();
    client.replies.set('/v1/portal/me', () => identity.promise);
    const background = client.controller.loadMe({ background: true });
    client.replies.set('/v1/portal/me', async () => response(503));
    client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
      response(403),
    );
    const denied = client.node('factory-btn-load-labels').dispatch('click');
    await flush();
    expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(3);
    identity.resolve(response(503));
    await Promise.all([background, denied]);
    expect(client.node('factory-repo-scope').value).toBe(addedScope.repoScope);
    expect(client.node('factory-required-checks').value).toBe('unsaved-check');
    expect(client.node('factory-join-command').value).toBe(joinCommand);
    expect(client.node('factory-labels-status').textContent).toMatch(
      /denied|permission|forbidden|cannot|unavailable/i,
    );
  });

  it('does not restore administration when logout precedes both identity responses', async () => {
    const client = fixture();
    await addRepository(client);
    await client.node('factory-btn-mint-invite').dispatch('click');
    const oldIdentity = deferred<FactoryResponse>();
    const freshIdentity = deferred<FactoryResponse>();
    client.replies.set('/v1/portal/me', () => oldIdentity.promise);
    const background = client.controller.loadMe({ background: true });
    client.replies.set('/v1/portal/me', () => freshIdentity.promise);
    client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
      response(403),
    );
    const denied = client.node('factory-btn-load-labels').dispatch('click');
    await flush();
    expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(3);
    await client.node('factory-logout-form').dispatch('submit');
    freshIdentity.resolve(response(200, expandedIdentity));
    oldIdentity.resolve(response(200, operatorIdentity));
    await Promise.all([background, denied]);
    expect(client.node('factory-panel-admin').hidden).toBe(true);
    expect(client.node('factory-badge-login').textContent).toBe('');
    expect(client.node('factory-repo-scope').value).toBe('');
    expect(client.node('factory-join-command').value).toBe('');
    expect(client.node('factory-labels-status').textContent).toBe('');
  });

  it.each([200, 401, 403])(
    'preserves drafts after a fresh valid identity check despite stale background HTTP %s',
    async (oldStatus) => {
      const client = fixture();
      await addRepository(client);
      await client.node('factory-btn-mint-invite').dispatch('click');
      client.node('factory-required-checks').value = 'unsaved-check';
      const oldIdentity = deferred<FactoryResponse>();
      client.replies.set('/v1/portal/me', () => oldIdentity.promise);
      const background = client.controller.loadMe({ background: true });
      client.replies.set('/v1/portal/me', async () => response(200, expandedIdentity));
      client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
        response(403, { message: 'SECRET-UPSTREAM-DETAIL' }),
      );
      const denied = client.node('factory-btn-load-labels').dispatch('click');
      await flush();
      expect(client.fetch.mock.calls.filter(([url]) => url === '/v1/portal/me')).toHaveLength(3);
      await denied;
      oldIdentity.resolve(response(oldStatus, operatorIdentity));
      await background;
      expect(client.node('factory-panel-admin').hidden).toBe(false);
      expect(client.node('factory-repo-scope').value).toBe(addedScope.repoScope);
      expect(client.node('factory-required-checks').value).toBe('unsaved-check');
      expect(client.node('factory-join-command').value).toBe(joinCommand);
      expect(client.node('factory-labels-status').textContent).toMatch(/denied|permission/i);
      expect(client.text()).not.toContain('SECRET-');
    },
  );

  it('mounts operator administration controls', () => {
    expect(FACTORY_PORTAL_VIEWS_HTML).toContain('id="factory-panel-admin"');
  });

  it('only exposes administration to cookie-authenticated operators', async () => {
    const client = fixture();
    expect(client.node('factory-panel-admin').hidden).toBe(true);
    client.controller.updateSnapshot({ ...operatorIdentity, operatorMode: true });
    expect(client.node('factory-panel-admin').hidden).toBe(true);
    await client.node('factory-btn-discover').dispatch('click');
    await client.node('factory-scope-form').dispatch('submit');
    await client.node('factory-btn-mint-invite').dispatch('click');
    expect(client.fetch).not.toHaveBeenCalled();
    client.replies.set('/v1/portal/me', async () =>
      response(200, { ...operatorIdentity, role: 'contributor' }),
    );
    await client.controller.loadMe();
    expect(client.node('factory-panel-admin').hidden).toBe(true);
    await client.node('factory-btn-discover').dispatch('click');
    expect(client.fetch).toHaveBeenCalledTimes(1);
    client.replies.set('/v1/portal/me', async () => response(200, operatorIdentity));
    await client.controller.loadMe();
    expect(client.node('factory-panel-admin').hidden).toBe(false);
    expect(client.fetch.mock.calls.map(([url]) => url)).toEqual(['/v1/portal/me', '/v1/portal/me']);
    client.controller.selectView('keys');
    expect(client.node('factory-panel-admin').hidden).toBe(true);
    client.controller.selectView('factory');
    expect(client.node('factory-panel-admin').hidden).toBe(false);
    client.controller.selectView('kanban');
    expect(client.node('factory-panel-admin').hidden).toBe(true);
  });

  it('discovers repositories and disabled configured scopes through private cookie requests', async () => {
    const client = fixture();
    await client.controller.loadMe();
    await client.node('factory-btn-discover').dispatch('click');
    await flush();
    for (const path of ['/repositories', '/scopes'])
      expect(client.fetch).toHaveBeenCalledWith(prefix + path, {
        cache: 'no-store',
        credentials: 'same-origin',
      });
    const choices = client.node('factory-repositories');
    expect(choices.textContent).toContain('owner/new');
    expect(client.node('factory-configured-scopes').textContent).toContain('owner/existing');
    expect(client.node('factory-configured-scopes').textContent).toMatch(/disabled/i);
    const discovered = choices.children.find((choice) => choice.textContent.includes('owner/new'))!;
    choices.value = discovered.value;
    await choices.dispatch('change');
    expect(client.node('factory-repo-scope').value).toBe('owner/new');
    expect(client.node('factory-eligible-label').value).toBe('postbox');
    expect(mutations(client)).toHaveLength(0);
  });

  it.each([
    '',
    'owner',
    'https://github.com/owner/repo',
    'owner/repo/extra',
    'owner/.',
    'owner/..',
    'owner/repo?query',
    'x'.repeat(40) + '/repo',
    'owner/' + 'x'.repeat(101),
  ])('validates owner/repo entry before contacting the coordinator: %j', async (value) => {
    const client = fixture();
    await client.controller.loadMe();
    expect(client.node('factory-eligible-label').value).toBe('postbox');
    client.node('factory-repo-scope').value = value;
    const event = await client.node('factory-scope-form').dispatch('submit');
    expect(event.preventDefault).toHaveBeenCalled();
    expect(client.node('factory-admin-status').textContent).toMatch(/owner\/repo/i);
    expect(mutations(client)).toHaveLength(0);
  });

  it.each([
    ['eligible-label', ''],
    ['eligible-label', 'x'.repeat(129)],
    ['max-concurrent', '0'],
    ['max-concurrent', '33'],
    ['max-concurrent', '1.5'],
    ['max-concurrent', 'Infinity'],
    ['qa-stage', 'invalid'],
    ['coordination-mode', 'invalid'],
    ['required-checks', 'x'.repeat(129)],
    ['required-checks', Array.from({ length: 33 }, (_, i) => 'check-' + i).join('\n')],
  ])('validates the %s field before saving', async (field, value) => {
    const client = fixture();
    await client.controller.loadMe();
    client.node('factory-repo-scope').value = addedScope.repoScope;
    client.node('factory-' + field).value = value;
    await client.node('factory-scope-form').dispatch('submit');
    expect(client.node('factory-admin-status').textContent.length).toBeGreaterThan(0);
    expect(mutations(client)).toHaveLength(0);
  });

  it('saves only editable settings with a fresh portal CSRF token and exposes invite minting immediately', async () => {
    const client = fixture();
    const labels = deferred<FactoryResponse>();
    client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', () => labels.promise);
    await client.controller.loadMe();
    client.replies.set('/v1/portal/me', async () =>
      response(200, { ...operatorIdentity, csrfToken: 'fresh-portal-csrf' }),
    );
    await client.controller.loadMe({ background: true });
    client.controller.updateSnapshot({ csrfToken: 'untrusted-snapshot-csrf' });
    client.node('factory-repo-scope').value = 'Owner/New';
    client.node('factory-required-checks').value = 'test\nlint';
    await client.node('factory-scope-form').dispatch('submit');
    const [url, init] = mutations(client)[0]!;
    expect(url).toBe(prefix + '/repositories/onboard');
    expect(init?.credentials).toBe('same-origin');
    expect(init?.headers).toEqual({
      'content-type': 'application/json',
      'x-csrf-token': 'fresh-portal-csrf',
    });
    expect(JSON.parse(init!.body!)).toMatchObject({
      repoScope: expect.stringMatching(/^owner\/new$/i),
      expectedRevision: 0,
      settings: {
        eligibleLabel: 'postbox',
        qaStage: 'required',
        coordinationMode: 'hybrid',
        maxConcurrent: 1,
        requiredChecks: ['test', 'lint'],
        enabled: true,
      },
    });
    expect(client.node('factory-panel-invite').hidden).toBe(false);
    expect(client.node('factory-btn-mint-invite').disabled).toBe(false);
    expect(client.node('factory-scope-revision').textContent).toContain('1');
    expect(client.node('factory-labels-status').textContent).toMatch(/loading/i);
    labels.resolve(response(200, { labels: [] }));
    await flush();
  });

  it('loads all editable settings and sends the selected configured revision without identity or policies', async () => {
    const client = fixture();
    await selectExisting(client);
    expect(client.node('factory-repo-scope').value).toBe(scope.repoScope);
    expect(client.node('factory-repo-scope').readOnly).toBe(true);
    expect(client.node('factory-eligible-label').value).toBe('ready');
    expect(client.node('factory-qa-stage').value).toBe('off');
    expect(client.node('factory-coordination-mode').value).toBe('team_lead');
    expect(client.node('factory-max-concurrent').value).toBe('2');
    expect(client.node('factory-required-checks').value).toBe('test\nlint');
    expect(client.node('factory-scope-enabled').checked).toBe(false);
    client.node('factory-eligible-label').value = 'postbox';
    client.node('factory-scope-enabled').checked = true;
    await client.node('factory-scope-form').dispatch('submit');
    const [url, init] = mutations(client)[0]!;
    expect(url).toBe(prefix + '/scopes/settings');
    const body = JSON.parse(init!.body!);
    expect(body).toMatchObject({
      scopeId: scope.scopeId,
      expectedRevision: 7,
      settings: {
        eligibleLabel: 'postbox',
        qaStage: 'off',
        coordinationMode: 'team_lead',
        maxConcurrent: 2,
        requiredChecks: ['test', 'lint'],
        enabled: true,
      },
    });
    expect(Object.keys(body.settings).sort()).toEqual([
      'coordinationMode',
      'eligibleLabel',
      'enabled',
      'maxConcurrent',
      'qaStage',
      'requiredChecks',
    ]);
    expect(client.node('factory-scope-revision').textContent).toContain('8');
    await client.node('factory-btn-new-scope').dispatch('click');
    expect(client.node('factory-repo-scope').readOnly).toBe(false);
    expect(client.node('factory-repo-scope').value).toBe('');
    expect(client.node('factory-eligible-label').value).toBe('postbox');
    expect(client.node('factory-panel-invite').hidden).toBe(true);
  });

  it('prevents duplicate submissions while a save is pending', async () => {
    const client = fixture();
    const pending = deferred<FactoryResponse>();
    client.replies.set(prefix + '/repositories/onboard', () => pending.promise);
    await client.controller.loadMe();
    client.node('factory-repo-scope').value = addedScope.repoScope;
    const saving = client.node('factory-scope-form').dispatch('submit');
    await flush();
    expect(client.node('factory-btn-save-scope').disabled).toBe(true);
    expect(client.node('factory-admin-status').textContent).toMatch(/saving/i);
    await client.node('factory-scope-form').dispatch('submit');
    expect(mutations(client)).toHaveLength(1);
    pending.resolve(response(200, addedScope));
    await saving;
    expect(client.node('factory-btn-save-scope').disabled).toBe(false);
  });

  it('preserves a draft across snapshots, navigation and unchanged identity refreshes', async () => {
    const client = fixture();
    await selectExisting(client);
    client.node('factory-eligible-label').value = 'unsaved-label';
    client.node('factory-required-checks').value = 'unsaved-check';
    client.node('factory-max-concurrent').value = '5';
    client.controller.updateSnapshot({ role: 'operator', scopes: [{ ...scope, revision: 99 }] });
    client.controller.selectView('hosts');
    await client.controller.loadMe({ background: true });
    client.controller.selectView('factory');
    expect(client.node('factory-eligible-label').value).toBe('unsaved-label');
    expect(client.node('factory-required-checks').value).toBe('unsaved-check');
    expect(client.node('factory-max-concurrent').value).toBe('5');
    expect(client.node('factory-scope-revision').textContent).toContain('7');
  });

  it('keeps the draft and revision on conflict until an explicit reload', async () => {
    const client = fixture();
    await selectExisting(client);
    client.replies.set(prefix + '/scopes/settings', async () =>
      response(409, { code: 'CONFLICT', message: 'SECRET-UPSTREAM-DETAIL' }),
    );
    client.node('factory-eligible-label').value = 'draft-label';
    await client.node('factory-scope-form').dispatch('submit');
    expect(client.node('factory-admin-status').textContent).toMatch(/conflict|changed/i);
    expect(client.node('factory-eligible-label').value).toBe('draft-label');
    expect(client.node('factory-scope-revision').textContent).toContain('7');
    expect(mutations(client)).toHaveLength(1);
    expect(client.text()).not.toContain('SECRET-');
    client.replies.set(prefix + '/scopes', async () =>
      response(200, { scopes: [{ ...scope, revision: 9, eligibleLabel: 'latest-label' }] }),
    );
    await client.node('factory-btn-reload-scope').dispatch('click');
    expect(client.node('factory-eligible-label').value).toBe('latest-label');
    expect(client.node('factory-scope-revision').textContent).toContain('9');
    await client.node('factory-scope-form').dispatch('submit');
    expect(JSON.parse(mutations(client)[1]![1]!.body!).expectedRevision).toBe(9);
  });

  it.each([400, 422, 502, 503, 'offline'] as const)(
    'retains a failed save draft and shows a safe error for %s',
    async (status) => {
      const client = fixture();
      await client.controller.loadMe();
      client.node('factory-repo-scope').value = addedScope.repoScope;
      client.node('factory-eligible-label').value = 'draft-label';
      client.replies.set(prefix + '/repositories/onboard', async () => {
        if (status === 'offline') throw new Error('SECRET-UPSTREAM-DETAIL');
        return response(status, { message: 'SECRET-UPSTREAM-DETAIL' });
      });
      await client.node('factory-scope-form').dispatch('submit');
      expect(client.node('factory-repo-scope').value).toBe(addedScope.repoScope);
      expect(client.node('factory-eligible-label').value).toBe('draft-label');
      expect(client.node('factory-admin-status').textContent).toMatch(
        /unavailable|cannot|failed|invalid|validation/i,
      );
      expect(client.node('factory-btn-save-scope').disabled).toBe(false);
      expect(client.node('factory-panel-invite').hidden).toBe(true);
      expect(client.text()).not.toContain('SECRET-');
    },
  );

  it('still lists configured scopes when upstream repository discovery is unavailable', async () => {
    const client = fixture();
    client.replies.set(prefix + '/repositories', async () =>
      response(503, { message: 'SECRET-UPSTREAM-DETAIL' }),
    );
    await client.controller.loadMe();
    await client.node('factory-btn-discover').dispatch('click');
    await flush();
    expect(client.node('factory-discovery-status').textContent).toMatch(/unavailable|cannot/i);
    expect(client.node('factory-configured-scopes').textContent).toContain(scope.repoScope);
    expect(client.node('factory-repo-scope').readOnly).toBe(false);
    expect(client.text()).not.toContain('SECRET-');
  });

  it('offers label creation only after inspection, and creates the saved eligible label explicitly', async () => {
    const client = fixture();
    await addRepository(client);
    expect(client.node('factory-labels-status').textContent).toMatch(/missing|not.*exist/i);
    expect(client.node('factory-btn-create-label').hidden).toBe(false);
    expect(mutations(client)).toHaveLength(1);
    await client.node('factory-btn-create-label').dispatch('click');
    const [url, init] = mutations(client)[1]!;
    expect(url).toBe(prefix + '/repositories/labels/ensure');
    expect(JSON.parse(init!.body!)).toMatchObject({
      scopeId: addedScope.scopeId,
      name: addedScope.eligibleLabel,
    });
    expect(client.node('factory-btn-create-label').hidden).toBe(true);
    expect(client.node('factory-labels-status').textContent).toMatch(/exist|created|ready/i);
  });

  it('does not offer missing-label creation when label inspection fails', async () => {
    const client = fixture();
    client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
      response(503, { message: 'SECRET-LABEL-DETAIL' }),
    );
    await addRepository(client);
    expect(client.node('factory-labels-status').textContent).toMatch(/unavailable|cannot/i);
    expect(client.node('factory-btn-create-label').hidden).toBe(true);
    await client.node('factory-btn-create-label').dispatch('click');
    expect(mutations(client)).toHaveLength(1);
    expect(client.node('factory-btn-mint-invite').disabled).toBe(false);
  });

  it('renders the saved label as literal text and does not create labels that already exist', async () => {
    const client = fixture();
    const label = '<b>postbox</b>';
    client.replies.set(prefix + '/repositories/onboard', async () =>
      response(200, { ...addedScope, eligibleLabel: label, credentials: 'SECRET-SCOPE' }),
    );
    client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', async () =>
      response(200, {
        labels: [{ id: '1', name: label, color: 'ededed', description: 'SECRET-DESCRIPTION' }],
      }),
    );
    await addRepository(client);
    expect(client.node('factory-eligible-label').value).toBe(label);
    expect(client.node('factory-labels-status').textContent).toContain(label);
    expect(client.node('factory-btn-create-label').hidden).toBe(true);
    await client.node('factory-btn-create-label').dispatch('click');
    expect(mutations(client)).toHaveLength(1);
    expect(client.text()).not.toContain('SECRET-');
    expect(client.values()).not.toContain('SECRET-');
  });

  it.each([401, 403])(
    'clears administration when a factory request returns %s and identity is revoked',
    async (status) => {
      const client = fixture();
      await addRepository(client);
      await client.node('factory-btn-mint-invite').dispatch('click');
      client.replies.set(prefix + '/scopes', async () => response(status));
      client.replies.set('/v1/portal/me', async () => response(401));
      await client.node('factory-btn-load-scopes').dispatch('click');
      expect(client.node('factory-panel-admin').hidden).toBe(true);
      expect(client.node('factory-panel-invite').hidden).toBe(true);
      expect(client.node('factory-join-command').value).toBe('');
      expect(client.node('factory-repo-scope').value).toBe('');
      expect(client.node('factory-badge-login').textContent).toBe('');
    },
  );

  it.each(['available', 'missing', 'denied'] as const)(
    'displays the server join command and supports %s clipboard access',
    async (mode) => {
      const writeText = vi.fn(async () => {
        if (mode === 'denied') throw new Error('clipboard denied');
      });
      const client = fixture(mode === 'missing' ? {} : { clipboard: { writeText } });
      await addRepository(client);
      await client.node('factory-btn-mint-invite').dispatch('click');
      const [url, init] = mutations(client)[1]!;
      expect(url).toBe(prefix + '/invites/create');
      expect(JSON.parse(init!.body!)).toEqual({
        scopeId: addedScope.scopeId,
        allowedRoles: ['dev', 'reviewer', 'qa'],
        maxSlotsCeiling: 1,
        maxUses: 1,
      });
      expect(client.node('factory-invite-result').hidden).toBe(false);
      const command = client.node('factory-join-command');
      expect(command.value).toBe(joinCommand);
      expect(command.readOnly).toBe(true);
      expect(client.values()).not.toContain('DO-NOT-DISPLAY-INSTALL-COMMAND');
      await client.node('factory-btn-copy-join').dispatch('click');
      if (mode === 'available') {
        expect(writeText).toHaveBeenCalledWith(joinCommand);
        expect(client.node('factory-invite-status').textContent).toMatch(/copied/i);
      } else {
        expect(command.focus).toHaveBeenCalled();
        expect(command.select).toHaveBeenCalled();
        expect(client.node('factory-invite-status').textContent).toMatch(/copy/i);
      }
    },
  );

  it.each(['logout', 'role-loss', 'expired', 'scope-loss'] as const)(
    'clears repository administration, form and invite state on %s',
    async (transition) => {
      const client = fixture();
      await addRepository(client);
      client.replies.set(prefix + '/scopes', async () =>
        response(200, { scopes: [scope, addedScope] }),
      );
      await client.node('factory-btn-discover').dispatch('click');
      await client.node('factory-btn-mint-invite').dispatch('click');
      expect(client.values()).toContain(inviteCode);
      if (transition === 'logout') await client.node('factory-logout-form').dispatch('submit');
      else {
        client.replies.set('/v1/portal/me', async () =>
          response(transition === 'expired' ? 401 : 200, {
            ...operatorIdentity,
            ...(transition === 'role-loss' ? { role: 'contributor' } : {}),
            ...(transition === 'scope-loss' ? { scopes: [], authorizedScopeIds: [] } : {}),
          }),
        );
        await client.controller.loadMe({ background: true });
      }
      expect(client.node('factory-panel-invite').hidden).toBe(true);
      expect(client.node('factory-join-command').value).toBe('');
      expect(client.node('factory-repo-scope').value).toBe('');
      expect(client.node('factory-repositories').textContent).not.toContain('owner/new');
      expect(client.node('factory-configured-scopes').textContent).not.toContain(scope.repoScope);
      expect(client.values()).not.toContain(inviteCode);
      expect(client.text()).not.toContain(inviteCode);
      if (transition !== 'scope-loss') expect(client.node('factory-panel-admin').hidden).toBe(true);
    },
  );

  it.each(['response', 'json'] as const)(
    'ignores stale invite %s after changing the selected scope',
    async (stage) => {
      const client = fixture();
      await addRepository(client);
      const pendingResponse = deferred<FactoryResponse>();
      const pendingJson = deferred<unknown>();
      client.replies.set(prefix + '/invites/create', async () =>
        stage === 'response'
          ? pendingResponse.promise
          : { ...response(200), json: () => pendingJson.promise },
      );
      const minting = client.node('factory-btn-mint-invite').dispatch('click');
      await flush();
      await client.node('factory-btn-new-scope').dispatch('click');
      pendingResponse.resolve(response(200, invite));
      pendingJson.resolve(invite);
      await minting;
      expect(client.node('factory-panel-invite').hidden).toBe(true);
      expect(client.node('factory-join-command').value).toBe('');
      expect(client.values()).not.toContain(inviteCode);
    },
  );

  it.each([401, 403])(
    'ignores stale invite HTTP %s after selecting a different scope',
    async (status) => {
      const client = fixture();
      await addRepository(client);
      const pending = deferred<FactoryResponse>();
      client.replies.set(prefix + '/invites/create', () => pending.promise);
      const minting = client.node('factory-btn-mint-invite').dispatch('click');
      await flush();
      await selectExisting(client);
      pending.resolve(response(status));
      await minting;
      expect(client.node('factory-panel-admin').hidden).toBe(false);
      expect(client.node('factory-badge-login').textContent).toBe(operatorIdentity.githubLogin);
      expect(client.node('factory-repo-scope').value).toBe(scope.repoScope);
      expect(client.node('factory-join-command').value).toBe('');
    },
  );

  it('ignores a stale label response after selecting a different repository', async () => {
    const client = fixture();
    const pending = deferred<FactoryResponse>();
    client.replies.set(prefix + '/repositories/labels?scopeId=owner%2Fnew', () => pending.promise);
    await addRepository(client);
    await selectExisting(client);
    expect(client.node('factory-eligible-label').value).toBe(scope.eligibleLabel);
    pending.resolve(
      response(200, {
        labels: [{ id: '1', name: 'postbox', color: 'ededed', description: null }],
      }),
    );
    await flush();
    expect(client.node('factory-eligible-label').value).toBe(scope.eligibleLabel);
    expect(client.node('factory-labels-status').textContent).toContain(scope.eligibleLabel);
    expect(client.node('factory-labels-status').textContent).toMatch(/missing|not.*exist/i);
    expect(client.node('factory-btn-create-label').hidden).toBe(false);
  });

  it.each(['logout', 'role-loss'] as const)(
    'ignores stale discovery and save responses after %s',
    async (transition) => {
      const client = fixture();
      const pendingDiscovery = deferred<FactoryResponse>();
      const pendingSave = deferred<FactoryResponse>();
      client.replies.set(prefix + '/repositories', () => pendingDiscovery.promise);
      client.replies.set(prefix + '/repositories/onboard', () => pendingSave.promise);
      await client.controller.loadMe();
      const discovering = client.node('factory-btn-discover').dispatch('click');
      client.node('factory-repo-scope').value = addedScope.repoScope;
      const saving = client.node('factory-scope-form').dispatch('submit');
      await flush();
      if (transition === 'logout') await client.node('factory-logout-form').dispatch('submit');
      else {
        client.replies.set('/v1/portal/me', async () =>
          response(200, { ...operatorIdentity, role: 'contributor' }),
        );
        await client.controller.loadMe();
      }
      pendingDiscovery.resolve(response(200, { repositories }));
      pendingSave.resolve(response(200, addedScope));
      await Promise.all([discovering, saving]);
      expect(client.node('factory-panel-admin').hidden).toBe(true);
      expect(client.node('factory-repo-scope').value).toBe('');
      expect(client.node('factory-repositories').textContent).not.toContain(addedScope.repoScope);
      expect(client.node('factory-panel-invite').hidden).toBe(true);
    },
  );

  it.each(['resolved', 'rejected'] as const)(
    'ignores delayed clipboard feedback when the invite was cleared: %s',
    async (outcome) => {
      const pending = deferred<void>();
      const client = fixture({ clipboard: { writeText: () => pending.promise } });
      await addRepository(client);
      await client.node('factory-btn-mint-invite').dispatch('click');
      const copying = client.node('factory-btn-copy-join').dispatch('click');
      await flush();
      await client.node('factory-logout-form').dispatch('submit');
      if (outcome === 'resolved') pending.resolve();
      else pending.reject(new Error('clipboard denied'));
      await copying;
      expect(client.node('factory-invite-status').textContent).toBe('');
      expect(client.node('factory-join-command').value).toBe('');
      expect(client.node('factory-join-command').focus).not.toHaveBeenCalled();
      expect(client.node('factory-join-command').select).not.toHaveBeenCalled();
    },
  );

  it.each(['mint', 'discovery'] as const)(
    'clears administration immediately during logout and ignores a pending %s response',
    async (operation) => {
      const client = fixture();
      await addRepository(client);
      client.replies.set(prefix + '/scopes', async () =>
        response(200, { scopes: [scope, addedScope] }),
      );
      await client.node('factory-btn-discover').dispatch('click');
      await client.node('factory-btn-mint-invite').dispatch('click');
      expect(client.node('factory-join-command').value).toBe(joinCommand);
      const pendingOperation = deferred<FactoryResponse>();
      const pendingLogout = deferred<FactoryResponse>();
      client.replies.set('/v1/portal/auth/logout', () => pendingLogout.promise);
      client.replies.set(
        prefix + (operation === 'mint' ? '/invites/create' : '/repositories'),
        () => pendingOperation.promise,
      );
      const working = client
        .node(operation === 'mint' ? 'factory-btn-mint-invite' : 'factory-btn-discover')
        .dispatch('click');
      await flush();
      const loggingOut = client.node('factory-logout-form').dispatch('submit');
      await flush();
      expect(client.node('factory-panel-admin').hidden).toBe(true);
      expect(client.node('factory-panel-invite').hidden).toBe(true);
      expect(client.node('factory-join-command').value).toBe('');
      expect(client.node('factory-repo-scope').value).toBe('');
      expect(client.node('factory-repositories').textContent).not.toContain(addedScope.repoScope);
      expect(client.node('factory-configured-scopes').textContent).not.toContain(scope.repoScope);
      pendingOperation.resolve(response(200, operation === 'mint' ? invite : { repositories }));
      await working;
      expect(client.node('factory-panel-admin').hidden).toBe(true);
      expect(client.node('factory-join-command').value).toBe('');
      expect(client.node('factory-repositories').textContent).not.toContain(addedScope.repoScope);
      pendingLogout.resolve(response(200));
      await loggingOut;
    },
  );

  it.each(['response', 'json'] as const)(
    'invalidates a pending invite %s as soon as saving starts',
    async (stage) => {
      const client = fixture();
      await addRepository(client);
      const pendingInvite = deferred<FactoryResponse>();
      const pendingJson = deferred<unknown>();
      const pendingSave = deferred<FactoryResponse>();
      client.replies.set(prefix + '/invites/create', async () =>
        stage === 'response'
          ? pendingInvite.promise
          : { ...response(200), json: () => pendingJson.promise },
      );
      client.replies.set(prefix + '/scopes/settings', () => pendingSave.promise);
      const minting = client.node('factory-btn-mint-invite').dispatch('click');
      await flush();
      client.node('factory-required-checks').value = 'test';
      const saving = client.node('factory-scope-form').dispatch('submit');
      await flush();
      expect(client.node('factory-btn-save-scope').disabled).toBe(true);
      pendingInvite.resolve(response(200, invite));
      pendingJson.resolve(invite);
      await minting;
      expect(client.node('factory-join-command').value).toBe('');
      expect(client.node('factory-invite-result').hidden).toBe(true);
      expect(client.node('factory-invite-status').textContent).not.toMatch(/invite ready/i);
      pendingSave.resolve(response(200, { ...addedScope, revision: 2, requiredChecks: ['test'] }));
      await saving;
      expect(client.node('factory-scope-revision').textContent).toContain('2');
      expect(client.node('factory-btn-mint-invite').disabled).toBe(false);
      expect(client.node('factory-join-command').value).toBe('');
    },
  );

  it('removes unavailable configured scopes and their selection on an authoritative refresh', async () => {
    const client = fixture();
    await selectExisting(client);
    expect(client.node('factory-configured-scopes').textContent).toContain(scope.repoScope);
    client.replies.set(prefix + '/scopes', async () => response(200, { scopes: [] }));
    await client.node('factory-btn-load-scopes').dispatch('click');
    expect(client.node('factory-configured-scopes').textContent).not.toContain(scope.repoScope);
    expect(client.node('factory-configured-scopes').value).toBe('');
    expect(client.node('factory-repo-scope').value).toBe('');
    expect(client.node('factory-scope-revision').textContent).toBe('');
    expect(client.node('factory-panel-invite').hidden).toBe(true);
  });

  it.each(['old-revision', 'empty'] as const)(
    'preserves a saved scope when an older configured-scope read returns %s',
    async (result) => {
      const client = fixture();
      await selectExisting(client);
      const pending = deferred<FactoryResponse>();
      client.replies.set(prefix + '/scopes', () => pending.promise);
      const refreshing = client.node('factory-btn-load-scopes').dispatch('click');
      await flush();
      client.node('factory-eligible-label').value = 'saved-label';
      client.replies.set(prefix + '/scopes/settings', async () =>
        response(200, { ...scope, revision: 8, eligibleLabel: 'saved-label' }),
      );
      await client.node('factory-scope-form').dispatch('submit');
      pending.resolve(response(200, { scopes: result === 'old-revision' ? [scope] : [] }));
      await refreshing;
      expect(client.node('factory-configured-scopes').textContent).toContain(scope.repoScope);
      expect(client.node('factory-configured-scopes').textContent).toContain('revision 8');
      expect(client.node('factory-configured-scopes').value).toBe(scope.scopeId);
      expect(client.node('factory-scope-revision').textContent).toBe('Revision 8');
      expect(client.node('factory-eligible-label').value).toBe('saved-label');
    },
  );

  it('shows a disabled mint action with an explanation for a disabled configured scope', async () => {
    const client = fixture();
    await selectExisting(client);
    expect(client.node('factory-panel-invite').hidden).toBe(false);
    expect(client.node('factory-btn-mint-invite').hidden).toBe(false);
    expect(client.node('factory-btn-mint-invite').disabled).toBe(true);
    expect(client.node('factory-invite-availability').textContent).toMatch(/enable|disabled/i);
    await client.node('factory-btn-mint-invite').dispatch('click');
    expect(mutations(client)).toHaveLength(0);
  });
});
