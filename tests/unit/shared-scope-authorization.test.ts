import { afterEach, describe, expect, it } from 'vitest';
import type { SharedConfiguration, SharedScopeAuthorizationRecord } from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import { registerInput, scopeInput, tenant, tokens } from '../helpers/shared-026';
import { coordinationHarness } from '../helpers/shared-026.coordination';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(kind: 'memory' | 'sqlite', durable = true) {
  const h = await coordinationHarness(kind, false, { inProcess: true });
  cleanup.push(h.close);
  const grant: SharedScopeAuthorizationRecord = {
    tenantId: tenant,
    scopeId: 'scope',
    installationId: '10',
    repositoryId: '20',
    operatorUserId: 'user-operator',
    automationCredentialId: 'automation',
    acceptedDesignReceiptId: 'design',
    requestId: 'grant-request',
    correlationId: 'grant-correlation',
    createdAt: h.clock.now().toISOString(),
    updatedAt: h.clock.now().toISOString(),
  };
  if (durable) h.store.putSharedScopeAuthorization(grant);
  const configuration: SharedConfiguration = {
    ...h.services.config.shared!,
    credentials: h.shared.credentials.map((credential) => ({
      ...credential,
      scopeIds: durable ? [] : [...credential.scopeIds],
      repositories: durable ? [] : [...credential.repositories],
    })),
  };
  const service = buildServices(
    { ...h.services.config, shared: configuration },
    h.store,
    h.clock,
  ).shared!;
  const update = { ...scopeInput('durable-update'), expectedRevision: 1 };
  const status = { contractVersion: '1.0', correlationId: 'status', runId: h.runId };
  return { ...h, grant, configuration, service, update, status };
}

describe.each(['memory', 'sqlite'] as const)('%s shared durable scope authorization', (kind) => {
  it('authorizes operator scope updates, mission control and status after configuration reload', async () => {
    const h = await fixture(kind);
    const credential = h.configuration.credentials[0]!;
    credential.id = 'rotated-operator';
    expect(h.service.missionControlAccess(tokens.operator).scopes).toEqual(new Set(['scope']));
    await expect(h.service.execute('status', tokens.operator, h.status)).resolves.toMatchObject({
      runId: h.runId,
    });
    await expect(h.service.execute('scope_put', tokens.operator, h.update)).resolves.toMatchObject({
      scopeId: 'scope',
      revision: 2,
    });
    expect(credential.scopeIds).toEqual([]);
    expect(credential.repositories).toEqual([]);
  });

  it('lets designated automation observe scopes without obtaining operator permission', async () => {
    const h = await fixture(kind);
    const credential = h.configuration.credentials[0]!;
    credential.id = 'automation';
    credential.userId = 'automation-user';
    credential.permissions = ['watch', 'reconcile'];
    expect(h.service.missionControlAccess(tokens.operator).scopes).toEqual(new Set(['scope']));
    await expect(h.service.execute('scope_put', tokens.operator, h.update)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(h.service.execute('status', tokens.operator, h.status)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it.each(['deleted', 'revoked', 'expired', 'audience', 'permissions'] as const)(
    'checks current credential %s before replaying a granted operation',
    async (change) => {
      const h = await fixture(kind);
      await h.service.execute('scope_put', tokens.operator, h.update);
      const credential = { ...h.configuration.credentials[0]! };
      h.configuration.credentials = change === 'deleted' ? [] : [credential];
      if (change === 'revoked') credential.revokedAt = h.clock.now().toISOString();
      if (change === 'expired') credential.expiresAt = h.clock.now().toISOString();
      if (change === 'audience') credential.audience = 'legacy';
      if (change === 'permissions') credential.permissions = [];
      const code = change === 'permissions' ? 'FORBIDDEN' : 'UNAUTHENTICATED';
      await expect(h.service.execute('scope_put', tokens.operator, h.update)).rejects.toMatchObject(
        { code },
      );
      expect(() => h.service.missionControlAccess(tokens.operator)).toThrow(
        expect.objectContaining({ code }),
      );
      expect(h.store.getSharedScope(tenant, 'scope')!.revision).toBe(2);
    },
  );

  it('rechecks permissions after repository verification and before any scope write', async () => {
    const h = await fixture(kind);
    let verified = false;
    h.configuration.verifyRepository = async (identity) => {
      verified = true;
      h.configuration.credentials[0]!.permissions = [];
      return identity;
    };
    await expect(h.service.execute('scope_put', tokens.operator, h.update)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(verified).toBe(true);
    expect(h.store.getSharedScope(tenant, 'scope')!.revision).toBe(1);
  });

  it('does not turn matching operator subject or automation IDs into contributor pool access', async () => {
    const h = await fixture(kind);
    const contributor = h.configuration.credentials[1]!;
    contributor.permissions = ['contribute', 'plan', 'watch'];
    h.store.putSharedScopeAuthorization({
      ...h.grant,
      operatorUserId: contributor.userId,
      automationCredentialId: contributor.id,
    });
    expect(h.service.missionControlAccess(tokens.contributor).scopes).toEqual(new Set());
    await expect(
      h.service.execute('host_register', tokens.contributor, registerInput('isolated')),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      h.service.execute('scope_put', tokens.contributor, h.update),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(h.service.execute('status', tokens.contributor, h.status)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('preserves static scope and repository authority without a durable grant', async () => {
    const h = await fixture(kind, false);
    expect(h.service.missionControlAccess(tokens.operator).scopes).toEqual(new Set(['scope']));
    await expect(h.service.execute('status', tokens.operator, h.status)).resolves.toMatchObject({
      runId: h.runId,
    });
    await expect(h.service.execute('scope_put', tokens.operator, h.update)).resolves.toMatchObject({
      revision: 2,
    });
    h.configuration.credentials[0]!.repositories = [];
    expect(h.service.missionControlAccess(tokens.operator).scopes).toEqual(new Set());
    await expect(h.service.execute('status', tokens.operator, h.status)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(h.service.execute('scope_put', tokens.operator, h.update)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('retains scope disablement even with a matching stored grant', async () => {
    const h = await fixture(kind);
    h.store.putSharedScope({ ...h.store.getSharedScope(tenant, 'scope')!, enabled: false });
    expect(h.service.missionControlAccess(tokens.operator).scopes).toEqual(new Set());
    await expect(h.service.execute('status', tokens.operator, h.status)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});
