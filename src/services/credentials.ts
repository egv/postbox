import { assertLegacyAccess } from './shared-access';
import { randomBytes } from 'node:crypto';
import type { Clock } from '../domain/clock';
import { newId } from '../domain/ids';
import { hashToken } from '../http/auth';
import type { Actor, Credential, Tenant } from '../domain/types';
import type { Store } from '../store/store';

export interface ProvisionResult {
  tenantId: string;
  actorId: string;
  /** The raw bearer token — returned once, never stored (only its hash is). */
  token: string;
}

/** Provisions tenants, actors, and their bearer credentials for multi-user mode. */
export class CredentialService {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
  ) {}

  provision(
    tenantId: string,
    displayName: string,
    kind: 'agent' | 'human' = 'agent',
  ): ProvisionResult {
    assertLegacyAccess(this.store, tenantId);
    const now = this.clock.now().toISOString();
    this.ensureTenant(tenantId, now);
    const actor: Actor = { id: newId(), tenantId, displayName, kind, createdAt: now };
    this.store.insertActor(actor);
    const token = randomBytes(24).toString('base64url');
    const credential: Credential = {
      id: newId(),
      tenantId,
      actorId: actor.id,
      tokenHash: hashToken(token),
      createdAt: now,
      revokedAt: null,
    };
    this.store.insertCredential(credential);
    return { tenantId, actorId: actor.id, token };
  }

  private ensureTenant(tenantId: string, now: string): void {
    if (!this.store.getTenant(tenantId)) {
      const tenant: Tenant = { id: tenantId, name: tenantId, createdAt: now };
      this.store.insertTenant(tenant);
    }
  }
}
