import type { CrossCrewDeclarations } from '../../src/domain/cross-crew';
import type { SharedRunRecord, SharedScopeRecord } from '../../src/domain/shared';
import type { CrewRunState } from '../../src/domain/types';
import { sharedServiceAccess } from '../../src/services/shared-access';
import type { Store } from '../../src/store/store';

export const tenantId = 'shared:bulletins-059';
export const scopeId = 'scope';
export const now = '2026-12-20T10:00:00.000Z';
export type BulletinRun = SharedRunRecord & CrossCrewDeclarations;

export function authorized<T>(action: () => T, scope = scopeId, tenant = tenantId): T {
  return sharedServiceAccess(
    { credentialId: 'operator', userId: 'operator', poolId: null, tenantId: tenant },
    scope,
    'reconcile',
  )(action);
}

export function seedScope(store: Store, tenant = tenantId, scope = scopeId): void {
  if (store.getSharedScope(tenant, scope)) return;
  const record: SharedScopeRecord = {
    tenantId: tenant,
    scopeId: scope,
    installationId: '10',
    repositoryId: '20',
    owner: 'owner',
    repository: 'repo',
    integrationId: 'integration',
    eligibleLabel: 'crew',
    allowedPoolIds: ['pool'],
    plannerPoolIds: ['pool'],
    requiredChecks: ['test'],
    maxConcurrent: 3,
    enabled: true,
    acceptedDesignReceiptId: 'design',
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
  store.putSharedScope(record);
}

export function seedRun(
  store: Store,
  runId: string,
  options: {
    tenantId?: string;
    scopeId?: string;
    territory?: string[];
    contracts?: string[];
    nativeTerritory?: string[];
    state?: CrewRunState;
    blocked?: boolean;
  } = {},
): BulletinRun {
  const tenant = options.tenantId ?? tenantId;
  const scope = options.scopeId ?? scopeId;
  seedScope(store, tenant, scope);
  store.insertCrewRun({
    id: runId,
    tenantId: tenant,
    brief: runId,
    territory: options.nativeTerritory ?? options.territory ?? ['src/common'],
    workingContext: { repoPath: '/tmp/bulletins-059', isolation: 'shared' },
    config: { mode: 'autonomous', workerConcurrency: 2, reviewIterationCap: 3, models: {} },
    state: options.state ?? 'executing',
    summary: null,
    createdAt: now,
    updatedAt: now,
  });
  const actorId = `coordinator:${runId}`;
  store.insertActor({
    id: actorId,
    tenantId: tenant,
    displayName: `Planner ${runId}`,
    kind: 'agent',
    createdAt: now,
  });
  const metadata: BulletinRun = {
    tenantId: tenant,
    runId,
    scopeId: scope,
    parentIssueId: `issue-${runId}`,
    territory: options.territory ?? ['src/common'],
    contracts: options.contracts ?? [],
    planningAttempt: 0,
    planningState: 'planned',
    projectionState: 'confirmed',
    taskLabels: {},
    memberIdentities: [],
    coordination: {
      coordinatorActorId: actorId,
      invitations: [],
      assignments: [],
      outcomes: [],
      reviewBindings: [],
      quarantines: [],
      recoveries: [],
      invitationGeneration: 0,
    },
    ...(options.blocked
      ? { reconciliation: { blocked: 'repository_revoked' as const, decisions: {} } }
      : {}),
  };
  store.putSharedRun(metadata);
  return metadata;
}

export function seedTask(
  store: Store,
  runId: string,
  key: string,
  declarations: Pick<CrossCrewDeclarations, 'territory' | 'contracts'> = {},
  tenant = tenantId,
): string {
  const taskId = `${runId}:${key}`;
  store.insertTask({
    id: taskId,
    tenantId: tenant,
    crewRunId: runId,
    description: key,
    dependsOn: [],
    state: 'ready',
    claimedBy: null,
    attempt: 0,
    createdAt: now,
    updatedAt: now,
  });
  const metadata = store.getSharedRun(tenant, runId)!;
  metadata.taskLabels[taskId] = {
    key,
    title: key,
    capabilities: [],
    reviewCapabilities: [],
    integration: false,
    ...declarations,
  };
  store.putSharedRun(metadata);
  return taskId;
}
