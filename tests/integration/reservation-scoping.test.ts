import { describe, it, expect } from 'vitest';
import { MemoryStore } from '../../src/store/memory';
import { SqliteStore } from '../../src/store/sqlite/sqlite-store';
import { ReservationService } from '../../src/services/reservations';
import { FakeClock } from '../../src/domain/clock';
import { PostboxError } from '../../src/domain/errors';
import { DEFAULT_TENANT, type Caller, type Reservation } from '../../src/domain/types';

const caller = (a: string): Caller => ({ tenantId: DEFAULT_TENANT, actorId: a });

// Feature 017: held-reservation uniqueness is scoped to the crew run, so two
// crews isolated in different worktrees don't collide on the same relative path,
// while members of one run (sharing a checkout) still coordinate.
describe('reservation scoping by crew run (017)', () => {
  it('lets two different runs hold the same relative path', () => {
    const svc = new ReservationService(new MemoryStore(), new FakeClock());
    svc.reserve(caller('w1'), 'schema.sql', 'run-A');
    expect(() => svc.reserve(caller('w2'), 'schema.sql', 'run-B')).not.toThrow();
  });

  it('still blocks two holders of the same path within one run', () => {
    const svc = new ReservationService(new MemoryStore(), new FakeClock());
    svc.reserve(caller('w1'), 'schema.sql', 'run-A');
    expect(() => svc.reserve(caller('w2'), 'schema.sql', 'run-A')).toThrowError(PostboxError);
  });

  it('keeps non-crew (bus) reservations globally unique per path', () => {
    const svc = new ReservationService(new MemoryStore(), new FakeClock());
    svc.reserve(caller('a'), 'docs/x.md'); // no crewRunId → shared bus scope
    expect(() => svc.reserve(caller('b'), 'docs/x.md')).toThrowError(PostboxError);
  });

  it('sqlite: the held-reservation unique index is scoped per run', () => {
    const store = new SqliteStore(':memory:');
    const base: Omit<Reservation, 'id' | 'crewRunId'> = {
      tenantId: DEFAULT_TENANT,
      path: 'schema.sql',
      holderActorId: 'w',
      state: 'held',
      createdAt: 't0',
      releasedAt: null,
    };
    store.insertReservation({ ...base, id: '1', crewRunId: 'run-A' });
    // Different run, same path: allowed on disk.
    expect(() => store.insertReservation({ ...base, id: '2', crewRunId: 'run-B' })).not.toThrow();
    // Same run, same path: the unique index rejects it.
    expect(() => store.insertReservation({ ...base, id: '3', crewRunId: 'run-A' })).toThrow();

    expect(store.getHeldReservationByPath(DEFAULT_TENANT, 'schema.sql', 'run-A')?.id).toBe('1');
    expect(store.getHeldReservationByPath(DEFAULT_TENANT, 'schema.sql', 'run-C')).toBeUndefined();
    store.close();
  });
});
