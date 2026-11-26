import { AsyncLocalStorage } from 'node:async_hooks';
import { PostboxError } from '../domain/errors';
import type { Store } from '../store/store';
import type { SharedOperation, SharedPrincipal } from '../domain/shared';

export const isSharedTenant = (tenantId: string) => tenantId.startsWith('shared:');
interface SharedAccess {
  principal: SharedPrincipal;
  operation: SharedOperation;
  scopeId: string;
  active: boolean;
}
const access = new AsyncLocalStorage<SharedAccess>();

/** Private runtime closure: only SharedService creates one after authentication. */
export function sharedServiceAccess(
  principal: SharedPrincipal,
  scopeId: string,
  operation: SharedOperation,
) {
  return <T>(callback: () => T): T => {
    const capability = { principal, scopeId, operation, active: true };
    return access.run(capability, () => {
      try {
        return callback();
      } finally {
        capability.active = false;
      }
    });
  };
}
/** Guards payload reads as well as writes. The metadata probe returns no private row. */
export function assertLegacyAccess(
  store: Store,
  tenantId: string,
  ...ids: Array<string | undefined>
): void {
  const capability = access.getStore();
  if (capability?.active && capability.principal.tenantId === tenantId) return;
  if (
    isSharedTenant(tenantId) ||
    ids.some((id) => id !== undefined && store.isSharedResourceId(id))
  ) {
    throw new PostboxError('FORBIDDEN', 'shared resources require dedicated authorization');
  }
}
