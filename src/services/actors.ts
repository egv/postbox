import { assertLegacyAccess } from './shared-access';
import type { Clock } from '../domain/clock';
import { newId } from '../domain/ids';
import { DEFAULT_TENANT, type Actor, type ActorKind } from '../domain/types';
import type { Store } from '../store/store';

export interface RegisterActorInput {
  displayName: string;
  kind: ActorKind;
}

export class ActorService {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
  ) {}

  register(tenantId: string, input: RegisterActorInput): Actor {
    assertLegacyAccess(this.store, tenantId);
    const actor: Actor = {
      id: newId(),
      tenantId,
      displayName: input.displayName,
      kind: input.kind,
      createdAt: this.clock.now().toISOString(),
    };
    this.store.insertActor(actor);
    return actor;
  }

  /** Read-only: list the tenant's actors as summaries (feature 002). */
  list(tenantId: string): Array<{ id: string; displayName: string; kind: Actor['kind'] }> {
    assertLegacyAccess(this.store, tenantId);
    return this.store
      .listActors(tenantId)
      .map((a) => ({ id: a.id, displayName: a.displayName, kind: a.kind }));
  }
}

/** Ensure the well-known default tenant exists (single-user/local mode). */
export function ensureDefaultTenant(store: Store, clock: Clock): void {
  if (!store.getTenant(DEFAULT_TENANT)) {
    store.insertTenant({
      id: DEFAULT_TENANT,
      name: 'default',
      createdAt: clock.now().toISOString(),
    });
  }
}
