import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeClock } from '../../src/domain/clock';
import type { SharedCredential, SharedScopeRecord } from '../../src/domain/shared';
import {
  SharedCrossCrewRuntime,
  type SharedCrossCrewRuntimeCollaborators,
} from '../../src/services/shared/shared-cross-crew-runtime';
import type { SharedRunContext } from '../../src/services/shared/shared-context';
import { MemoryStore } from '../../src/store/memory';
import { scopeInput, tenant } from '../helpers/shared-026';

const now = '2026-12-28T10:00:00.000Z';
const stores: MemoryStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
});

function fixture(durable = true) {
  const store = new MemoryStore();
  stores.push(store);
  const clock = new FakeClock(new Date(now));
  const credential: SharedCredential = {
    id: 'automation',
    audience: 'shared-v1',
    tokenHash: 'unused-by-coordinator-selection',
    userId: 'automation-user',
    poolId: null,
    scopeIds: durable ? [] : ['scope'],
    permissions: ['operator'],
    repositories: durable ? [] : [{ installationId: '10', repositoryId: '20' }],
    roles: [],
    capabilities: [],
    workspaces: [],
    maxConcurrent: 1,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revokedAt: null,
  };
  const config = { credentials: [credential] };
  const scope: SharedScopeRecord = {
    ...scopeInput(),
    tenantId: tenant,
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  store.putSharedScope(scope);
  if (durable) {
    store.putSharedScopeAuthorization({
      tenantId: tenant,
      scopeId: scope.scopeId,
      installationId: scope.installationId,
      repositoryId: scope.repositoryId,
      operatorUserId: 'owner',
      automationCredentialId: credential.id,
      acceptedDesignReceiptId: scope.acceptedDesignReceiptId,
      requestId: 'onboarding',
      correlationId: 'onboarding',
      createdAt: now,
      updatedAt: now,
    });
  }
  store.putCrossCrewDependency({
    tenantId: tenant,
    scopeId: scope.scopeId,
    depId: 'dependency',
    upstreamRunId: 'upstream',
    dependentRunId: 'dependent',
    gitMode: 'wait_only',
    state: 'waiting',
    createdAt: now,
    updatedAt: now,
  });
  store.insertCrewRun({
    id: 'dependent',
    tenantId: tenant,
    brief: 'Dependent run',
    workingContext: { repoPath: '/tmp/dependent', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 1, reviewIterationCap: 1, models: {} },
    state: 'executing',
    summary: null,
    createdAt: now,
    updatedAt: now,
  });
  const metadata = {
    tenantId: tenant,
    runId: 'dependent',
    scopeId: scope.scopeId,
    parentIssueId: 'issue',
    planningAttempt: 0,
    planningState: 'planned' as const,
    projectionState: 'confirmed' as const,
    taskLabels: {},
    memberIdentities: [],
    coordination: {
      coordinatorActorId: 'coordinator',
      invitations: [],
      assignments: [],
      outcomes: [],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 0,
    },
  };
  const context: SharedRunContext = {
    scope: { ...scope, coordinationMode: 'hybrid', pactTimeoutSeconds: 60 },
    metadata,
    run: store.getCrewRun(tenant, 'dependent')!,
    coordination: metadata.coordination,
  };
  const boundRun = vi.fn(() => context);
  const collaborators = {
    boundRun,
    notify: vi.fn(),
  } as unknown as SharedCrossCrewRuntimeCollaborators;
  const runtime = new SharedCrossCrewRuntime(store, clock, config, tenant, collaborators);
  const refresh = vi.spyOn(runtime, 'refreshReady').mockImplementation(() => {});
  const complete = () =>
    store.transaction(() =>
      runtime.satisfyDownstreamCrossCrewDependenciesInTx(scope.scopeId, 'upstream', {
        now,
        correlationId: 'completion',
        operation: 'reconcile',
      }),
    );
  return { complete, refresh, boundRun, credential, config, store, scope };
}

describe('cross-crew coordinator scope authorization', () => {
  it('uses the designated automation credential with its normal watch and reconcile permissions', () => {
    const h = fixture();
    h.credential.permissions = ['watch', 'reconcile'];
    expect(h.complete()).toBe(true);
    expect(h.boundRun).toHaveBeenCalledWith(h.credential, 'dependent');
    expect(h.refresh).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'refreshes dependencies using current scope authority (durable=%s)',
    (durable) => {
      const h = fixture(durable);
      h.config.credentials = [structuredClone(h.credential)];
      expect(h.complete()).toBe(true);
      expect(h.boundRun).toHaveBeenCalledWith(h.config.credentials[0], 'dependent');
      expect(h.refresh).toHaveBeenCalledOnce();
    },
  );

  it.each([
    'deleted',
    'revoked',
    'expired',
    'audience',
    'permission',
    'watch-only',
    'binding',
  ] as const)('does not select a durable coordinator after %s changes', (change) => {
    const h = fixture();
    if (change === 'deleted') h.config.credentials = [];
    if (change === 'revoked') h.credential.revokedAt = now;
    if (change === 'expired') h.credential.expiresAt = now;
    if (change === 'audience') h.credential.audience = 'legacy';
    if (change === 'permission') h.credential.permissions = ['contribute'];
    if (change === 'watch-only') h.credential.permissions = ['watch'];
    if (change === 'binding') h.store.putSharedScope({ ...h.scope, repositoryId: '21' });
    expect(h.complete()).toBe(true);
    expect(h.boundRun).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
  });
});
