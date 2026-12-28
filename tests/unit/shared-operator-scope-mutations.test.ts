import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config';
import { FakeClock } from '../../src/domain/clock';
import type {
  SharedConfiguration,
  SharedCredential,
  SharedScopeInput,
} from '../../src/domain/shared';
import { buildServices } from '../../src/services/container';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import type { Store } from '../../src/store/store';

const tenantId = 'shared:operator-mutations';
const now = '2026-01-01T00:00:00.000Z';
const stores: Store[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  stores.splice(0).forEach((store) => store.close());
});

function fixture(kind: 'memory' | 'sqlite') {
  const store = kind === 'memory' ? new MemoryStore() : new SqliteStore(':memory:');
  stores.push(store);
  const credential: SharedCredential = {
    id: 'operator',
    audience: 'shared-v1',
    tokenHash: createHash('sha256').update('operator-bearer').digest('hex'),
    userId: 'owner',
    poolId: null,
    scopeIds: [],
    repositories: [],
    permissions: ['operator'],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 1,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const verifyRepository = vi.fn(async (identity) => identity);
  const config: SharedConfiguration = {
    collaborationId: 'operator-mutations',
    keyId: 'key',
    replayKey: Buffer.alloc(32, 1),
    credentials: [
      credential,
      {
        ...credential,
        id: 'automation',
        userId: 'automation',
        tokenHash: createHash('sha256').update('automation-bearer').digest('hex'),
        permissions: ['watch', 'reconcile'],
      },
    ],
    verifyRepository,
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
          reviewerUserId: 'reviewer',
          manifestDigest: 'a'.repeat(64),
          proofEvidenceDigest: 'b'.repeat(64),
          decision: 'SHIP',
          validatedByOperatorId: 'owner',
        },
      },
    ],
  };
  const clock = new FakeClock(new Date(now));
  const service = buildServices(
    loadConfig({ POSTBOX_LISTENER_PROFILE: 'shared' }, config),
    store,
    clock,
  ).shared!;
  const scope: SharedScopeInput = {
    contractVersion: '1.0',
    correlationId: 'corr',
    requestId: 'onboard',
    scopeId: 'owner/repo',
    expectedRevision: 0,
    integrationId: 'integration',
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
    eligibleLabel: 'ready',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: ['test'],
    maxConcurrent: 2,
    enabled: true,
    acceptedDesignReceiptId: 'design',
  };
  const request = {
    scopeId: scope.scopeId,
    requestId: 'onboard',
    correlationId: 'corr',
    repoScope: 'owner/repo',
  };
  const authenticate = () => credential;
  const prepare = vi.fn(async () => ({ scope, automationCredentialId: 'automation' }));
  const onboard = () => service.onboardOperatorScope(authenticate, request, prepare);
  const settings = {
    scopeId: scope.scopeId,
    requestId: 'settings',
    correlationId: 'corr',
    expectedRevision: 1,
    settings: { eligibleLabel: 'approved', maxConcurrent: 3 },
  };
  return {
    store,
    service,
    config,
    credential,
    verifyRepository,
    prepare,
    authenticate,
    scope,
    request,
    onboard,
    settings,
  };
}

describe.each(['memory', 'sqlite'] as const)(
  '%s authenticated operator scope mutations',
  (kind) => {
    it('rejects a valid non-operator before preparation or GitHub side effects', async () => {
      const h = fixture(kind);
      h.credential.permissions = ['watch'];
      await expect(h.onboard()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(h.prepare).not.toHaveBeenCalled();
      expect(h.verifyRepository).not.toHaveBeenCalled();
      expect(h.store.listSharedScopes(tenantId)).toEqual([]);
    });

    it.each(['permission', 'subject', 'revoked'] as const)(
      'revalidates %s at the preparation boundary before repository verification',
      async (change) => {
        const h = fixture(kind);
        h.prepare.mockImplementation(async () => {
          queueMicrotask(() => {
            if (change === 'permission') h.credential.permissions = [];
            if (change === 'subject') h.credential.userId = 'changed-owner';
            if (change === 'revoked') h.credential.revokedAt = now;
          });
          return { scope: h.scope, automationCredentialId: 'automation' };
        });
        await expect(h.onboard()).rejects.toMatchObject({
          code: change === 'revoked' ? 'UNAUTHENTICATED' : 'FORBIDDEN',
        });
        expect(h.prepare).toHaveBeenCalledTimes(1);
        expect(h.verifyRepository).not.toHaveBeenCalled();
        expect(h.store.listSharedScopes(tenantId)).toEqual([]);
        expect(
          h.store.getSharedScopeAuthorization(tenantId, h.scope.scopeId, '10', '20'),
        ).toBeUndefined();
        expect(
          h.store.getSharedRequest(tenantId, 'operator', 'factory_repository_onboard', 'onboard'),
        ).toBeUndefined();
      },
    );

    it.each(['permission', 'subject', 'revoked', 'automation', 'design'] as const)(
      'revalidates %s after GitHub verification before committing',
      async (change) => {
        const h = fixture(kind);
        h.verifyRepository.mockImplementation(async (identity) => {
          if (change === 'permission') h.credential.permissions = [];
          if (change === 'subject') h.credential.userId = 'other-owner';
          if (change === 'revoked') h.credential.revokedAt = now;
          if (change === 'automation') h.config.credentials[1]!.revokedAt = now;
          if (change === 'design') h.config.acceptedDesigns![0]!.enabled = false;
          return identity;
        });
        await expect(h.onboard()).rejects.toMatchObject({
          code: change === 'revoked' ? 'UNAUTHENTICATED' : 'FORBIDDEN',
        });
        expect(h.store.listSharedScopes(tenantId)).toEqual([]);
        expect(
          h.store.getSharedScopeAuthorization(tenantId, h.scope.scopeId, '10', '20'),
        ).toBeUndefined();
        expect(
          h.store.getSharedRequest(tenantId, 'operator', 'factory_repository_onboard', 'onboard'),
        ).toBeUndefined();
      },
    );

    it.each(['putSharedScope', 'putSharedScopeAuthorization', 'putSharedRequest'] as const)(
      'rolls back scope, authorization and replay when %s fails',
      async (method) => {
        const h = fixture(kind);
        const reconcile = vi.spyOn(h.service.webhooks, 'request').mockImplementation(() => {});
        const spy = vi.spyOn(h.store, method).mockImplementationOnce(() => {
          throw new Error('injected write failure');
        });
        await expect(h.onboard()).rejects.toThrow('injected write failure');
        expect(h.store.listSharedScopes(tenantId)).toEqual([]);
        expect(
          h.store.getSharedScopeAuthorization(tenantId, h.scope.scopeId, '10', '20'),
        ).toBeUndefined();
        expect(
          h.store.getSharedRequest(tenantId, 'operator', 'factory_repository_onboard', 'onboard'),
        ).toBeUndefined();
        expect(reconcile).not.toHaveBeenCalled();
        spy.mockRestore();
        await expect(h.onboard()).resolves.toMatchObject({ revision: 1 });
        expect(reconcile).toHaveBeenCalledTimes(1);
        expect(reconcile).toHaveBeenCalledWith('integration');
      },
    );

    it('requests reconciliation only after onboarding scope, authorization and replay commit', async () => {
      const h = fixture(kind);
      const committed: unknown[] = [];
      const reconcile = vi.spyOn(h.service.webhooks, 'request').mockImplementation(() => {
        committed.push({
          scope: h.store.getSharedScope(tenantId, h.scope.scopeId),
          authorization: h.store.getSharedScopeAuthorization(tenantId, h.scope.scopeId, '10', '20'),
          replay: h.store.getSharedRequest(
            tenantId,
            'operator',
            'factory_repository_onboard',
            'onboard',
          ),
        });
      });
      const putRequest = h.store.putSharedRequest.bind(h.store);
      vi.spyOn(h.store, 'putSharedRequest').mockImplementation((request) => {
        expect(reconcile).not.toHaveBeenCalled();
        return putRequest(request);
      });

      const scope = await h.onboard();

      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledWith('integration');
      expect(committed).toEqual([
        {
          scope,
          authorization: expect.objectContaining({ scopeId: scope.scopeId }),
          replay: expect.objectContaining({ response: scope }),
        },
      ]);
    });

    it('discards onboarding reconciliation when an enclosing transaction rolls back', async () => {
      const h = fixture(kind);
      const reconcile = vi.spyOn(h.service.webhooks, 'request').mockImplementation(() => {});
      const transaction = h.store.transaction.bind(h.store);
      vi.spyOn(h.store, 'transaction').mockImplementationOnce((operation) =>
        transaction(() => {
          transaction(operation);
          expect(h.store.getSharedScope(tenantId, h.scope.scopeId)).toMatchObject({ revision: 1 });
          expect(reconcile).not.toHaveBeenCalled();
          throw new Error('enclosing transaction failed');
        }),
      );

      await expect(h.onboard()).rejects.toThrow('enclosing transaction failed');
      expect(h.store.getSharedScope(tenantId, h.scope.scopeId)).toBeUndefined();
      expect(
        h.store.getSharedScopeAuthorization(tenantId, h.scope.scopeId, '10', '20'),
      ).toBeUndefined();
      expect(
        h.store.getSharedRequest(tenantId, 'operator', 'factory_repository_onboard', 'onboard'),
      ).toBeUndefined();
      expect(reconcile).not.toHaveBeenCalled();

      await h.onboard();
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledWith('integration');
    });

    it('does not request reconciliation for disabled onboarding or an unchanged enabled setting', async () => {
      const h = fixture(kind);
      const reconcile = vi.spyOn(h.service.webhooks, 'request').mockImplementation(() => {});
      h.scope.enabled = false;
      await h.onboard();
      expect(reconcile).not.toHaveBeenCalled();

      const enabled = await h.service.updateOperatorScopeSettings(h.authenticate, {
        ...h.settings,
        settings: { enabled: true },
      });
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledWith('integration');
      reconcile.mockClear();

      await h.service.updateOperatorScopeSettings(h.authenticate, {
        ...h.settings,
        requestId: 'already-enabled',
        expectedRevision: enabled.revision,
        settings: { enabled: true },
      });
      expect(reconcile).not.toHaveBeenCalled();
    });

    it('schedules a committed re-enablement once and schedules nothing on failed settings writes', async () => {
      const h = fixture(kind);
      const reconcile = vi.spyOn(h.service.webhooks, 'request').mockImplementation(() => {});
      await h.onboard();
      reconcile.mockClear();
      const disabled = await h.service.updateOperatorScopeSettings(h.authenticate, {
        ...h.settings,
        requestId: 'disable',
        settings: { enabled: false },
      });
      expect(reconcile).not.toHaveBeenCalled();
      const enable = {
        ...h.settings,
        requestId: 'enable',
        expectedRevision: disabled.revision,
        settings: { enabled: true },
      };
      const write = vi.spyOn(h.store, 'putSharedRequest').mockImplementationOnce(() => {
        throw new Error('injected replay failure');
      });
      await expect(h.service.updateOperatorScopeSettings(h.authenticate, enable)).rejects.toThrow(
        'injected replay failure',
      );
      expect(h.store.getSharedScope(tenantId, h.scope.scopeId)).toEqual(disabled);
      expect(reconcile).not.toHaveBeenCalled();
      write.mockRestore();

      const enabled = await h.service.updateOperatorScopeSettings(h.authenticate, enable);
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledWith('integration');
      expect(enabled).toMatchObject({ enabled: true, revision: disabled.revision + 1 });
      expect(await h.service.updateOperatorScopeSettings(h.authenticate, enable)).toEqual(enabled);
      expect(reconcile).toHaveBeenCalledTimes(1);
    });

    it('replays the exact onboarding record without rerunning discovery, verification or grants', async () => {
      const h = fixture(kind);
      const reconcile = vi.spyOn(h.service.webhooks, 'request').mockImplementation(() => {});
      const original = await h.onboard();
      await h.service.updateOperatorScopeSettings(h.authenticate, h.settings);
      h.request.correlationId = 'new-correlation';
      expect(await h.onboard()).toEqual(original);
      expect(h.prepare).toHaveBeenCalledTimes(1);
      expect(h.verifyRepository).toHaveBeenCalledTimes(2);
      expect(h.store.getSharedScope(tenantId, h.scope.scopeId)!.revision).toBe(2);
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledWith('integration');
      await expect(
        h.service.onboardOperatorScope(
          h.authenticate,
          { ...h.request, repoScope: 'owner/other' },
          h.prepare,
        ),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('merges settings, preserves hidden policies, checks stale revisions and replays the original result', async () => {
      const h = fixture(kind);
      const scope = await h.onboard();
      const protectedFields = {
        strictIssueSections: true,
        reviewIndependence: 'distinct_user' as const,
        evidenceOnlyPolicy: {
          enabled: true,
          policyVersion: 'v1',
          policyDigest: 'c'.repeat(64),
          allowedCategories: ['measurement' as const],
          requiredChecks: ['test'],
        },
        verificationPolicy: { rules: [] },
        mailboxes: { worker: 'worker-mailbox', reviewer: 'reviewer-mailbox' },
      };
      h.store.putSharedScope({ ...scope, ...protectedFields });
      const result = await h.service.updateOperatorScopeSettings(h.authenticate, h.settings);
      expect(result).toMatchObject({
        ...protectedFields,
        eligibleLabel: 'approved',
        maxConcurrent: 3,
        revision: 2,
      });
      expect(await h.service.updateOperatorScopeSettings(h.authenticate, h.settings)).toEqual(
        result,
      );
      await expect(
        h.service.updateOperatorScopeSettings(h.authenticate, {
          ...h.settings,
          requestId: 'stale',
        }),
      ).rejects.toMatchObject({ code: 'STALE_REVISION' });
      expect(h.store.getSharedScope(tenantId, h.scope.scopeId)).toEqual(result);
    });

    it('serializes concurrent onboarding retries into one scope and one authorization', async () => {
      const h = fixture(kind);
      const reconcile = vi.spyOn(h.service.webhooks, 'request').mockImplementation(() => {});
      const writeScope = vi.spyOn(h.store, 'putSharedScope');
      const writeAuthorization = vi.spyOn(h.store, 'putSharedScopeAuthorization');
      const [first, second] = await Promise.all([h.onboard(), h.onboard()]);
      expect(second).toEqual(first);
      expect(writeScope).toHaveBeenCalledTimes(1);
      expect(writeAuthorization).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledTimes(1);
      expect(reconcile).toHaveBeenCalledWith('integration');
    });

    it('checks settings revisions again after verification and retains a concurrent policy change', async () => {
      const h = fixture(kind);
      const original = await h.onboard();
      const concurrent = { ...original, revision: 2, reviewIndependence: 'distinct_user' as const };
      h.verifyRepository.mockImplementation(async (identity) => {
        h.store.putSharedScope(concurrent);
        return identity;
      });
      await expect(
        h.service.updateOperatorScopeSettings(h.authenticate, h.settings),
      ).rejects.toMatchObject({
        code: 'STALE_REVISION',
      });
      expect(h.store.getSharedScope(tenantId, h.scope.scopeId)).toEqual(concurrent);
      expect(
        h.store.getSharedRequest(tenantId, 'operator', 'factory_scope_settings_update', 'settings'),
      ).toBeUndefined();
    });

    it('keeps ordinary scope_put repository ceilings and rejects hidden fields in the settings seam', async () => {
      const h = fixture(kind);
      await expect(
        h.service.execute('scope_put', 'operator-bearer', h.scope),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(h.verifyRepository).not.toHaveBeenCalled();
      await h.onboard();
      const untrustedSettings = { ...h.settings.settings, acceptedDesignReceiptId: 'replacement' };
      await expect(
        h.service.updateOperatorScopeSettings(h.authenticate, {
          ...h.settings,
          settings: untrustedSettings,
        }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(h.store.getSharedScope(tenantId, h.scope.scopeId)!.revision).toBe(1);
    });
  },
);
