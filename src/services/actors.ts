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
