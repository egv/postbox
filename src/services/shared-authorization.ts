import type { SharedAcceptedDesign, SharedCredential, SharedRepository } from '../domain/shared';
import type { Store } from '../store/store';
import { factoryRepositoryAllowed, isFactoryOperatorContext } from './factory-operator-context';

type ScopeBinding = SharedRepository & { scopeId: string };

/** Scope authority only: callers must authenticate the current credential first. */
export function hasSharedScopeAuthority(
  store: Store,
  tenantId: string,
  credential: SharedCredential,
  scope: ScopeBinding,
): boolean {
  if (isFactoryOperatorContext(credential)) {
    const current = store.getSharedScope(tenantId, scope.scopeId);
    if (current && !factoryRepositoryAllowed(credential, current)) return false;
  }
  if (
    credential.scopeIds.includes(scope.scopeId) &&
    credential.repositories.some(
      (repository) =>
        repository.installationId === scope.installationId &&
        repository.repositoryId === scope.repositoryId,
    )
  )
    return true;

  // Onboarding scope grants do not confer permissions or contributor pool authority.
  if (credential.poolId !== null) return false;
  const grant = store.getSharedScopeAuthorization(
    tenantId,
    scope.scopeId,
    scope.installationId,
    scope.repositoryId,
  );
  return (
    grant !== undefined &&
    ((credential.permissions.includes('operator') && grant.operatorUserId === credential.userId) ||
      grant.automationCredentialId === credential.id)
  );
}

/** Scope coverage only; accepted-design validity and current pins remain mandatory. */
export function hasSharedDesignScopeAuthority(
  store: Store,
  tenantId: string,
  scope: ScopeBinding,
  design: SharedAcceptedDesign,
): boolean {
  if (design.authorizedScopeIds.includes(scope.scopeId)) return true;
  const grant = store.getSharedScopeAuthorization(
    tenantId,
    scope.scopeId,
    scope.installationId,
    scope.repositoryId,
  );
  return grant?.acceptedDesignReceiptId === design.receiptId;
}
