import { assertLegacyAccess } from './shared-access';
import type { Clock } from '../domain/clock';
import { PostboxError } from '../domain/errors';
import { newId } from '../domain/ids';
import type { Caller, Reservation } from '../domain/types';
import type { Store } from '../store/store';

export class ReservationService {
  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
  ) {}

  reserve(caller: Caller, path: string, crewRunId?: string): Reservation {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId, crewRunId);
    // Scope the conflict to the crew run (feature 017): members of one run share a
    // checkout and must coordinate, but two runs isolated in different worktrees
    // must not collide on the same relative path.
    if (this.store.getHeldReservationByPath(caller.tenantId, path, crewRunId)) {
      throw new PostboxError('RESERVATION_CONFLICT', `path already reserved: ${path}`);
    }
    const reservation: Reservation = {
      id: newId(),
      tenantId: caller.tenantId,
      path,
      holderActorId: caller.actorId,
      crewRunId: crewRunId ?? null,
      state: 'held',
      createdAt: this.clock.now().toISOString(),
      releasedAt: null,
    };
    this.store.insertReservation(reservation);
    return reservation;
  }

  release(caller: Caller, id: string): void {
    assertLegacyAccess(this.store, caller.tenantId, caller.actorId, id);
    const reservation = this.store.getReservation(caller.tenantId, id);
    if (!reservation) throw new PostboxError('NOT_FOUND', `unknown reservation: ${id}`);
    if (reservation.holderActorId !== caller.actorId) {
      throw new PostboxError('FORBIDDEN', 'not your reservation');
    }
    if (reservation.state === 'held') {
      this.store.releaseReservation(id, this.clock.now().toISOString());
    }
  }
}
